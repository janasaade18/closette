import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import type { CutoutStrokeDto } from './dto/fix-cutout.dto';

const DEFAULT_ML_URL = 'http://127.0.0.1:8090';
const TIMEOUT_MS = 60_000;
/** Strokes come in quick after each other; Supabase is only asked once. */
const KEEP_SOURCES = 12;
const KEEP_MS = 30 * 60_000;

type Garment = Record<string, unknown>;

type Source = {
  /** WebP: the photo with the automatic cutout as its transparency. */
  data: Buffer;
  /** False for a piece saved before photos were kept: only its cutout is left. */
  hasPhoto: boolean;
  /** Already in the private bucket. */
  stored: boolean;
  until: number;
};

export type OpenCutout = {
  width: number;
  height: number;
  /** The photo, to see what can come back. Null when it was never kept. */
  photo: string | null;
  cutout: string;
  strokes: CutoutStrokeDto[];
  /** How large it shows on outfits; 1 is normal. */
  zoom: number;
};

/**
 * "Fix cutout". The app sends brush strokes, never pictures, so it works on a
 * slow connection. The garment service draws them on the kept photo.
 */
@Injectable()
export class CutoutService {
  private readonly logger = new Logger(CutoutService.name);
  /** By user and piece, so a source also proves whose piece it is. */
  private readonly sources = new Map<string, Source>();

  constructor(private readonly supabase: SupabaseService) {}

  /**
   * Keeps the photo of a piece that was just saved. The user doesn't wait for
   * this upload; if it fails, only bringing parts back is lost.
   */
  async keepPhoto(
    garmentId: string,
    profileId: string,
    data: Buffer,
  ): Promise<void> {
    const source = this.remember(garmentId, profileId, data, true, false);
    try {
      await this.store(garmentId, profileId, source);
      await this.supabase.updateGarment(garmentId, profileId, {
        cutout_source: 'photo',
      });
    } catch (error) {
      this.logger.warn(
        `The photo of piece ${garmentId} was not kept, so its cutout can only be erased later: ${messageOf(error)}`,
      );
    }
  }

  async open(garmentId: string, profileId: string): Promise<OpenCutout> {
    const garment = await this.garment(garmentId, profileId);
    const source = await this.source(garment, profileId);
    const strokes = savedStrokes(garment);
    const opened = await this.draw(source, strokes, 'open');
    return {
      width: Number(opened.width),
      height: Number(opened.height),
      photo: typeof opened.photo === 'string' ? opened.photo : null,
      cutout: String(opened.cutout),
      strokes,
      zoom: savedZoom(garment),
    };
  }

  async preview(
    garmentId: string,
    profileId: string,
    strokes: CutoutStrokeDto[],
    cropped = false,
  ): Promise<{ cutout: string }> {
    checkPoints(strokes);
    // Every stroke comes through here, so an open piece isn't looked up again.
    const source =
      this.known(garmentId, profileId) ??
      (await this.source(
        await this.garment(garmentId, profileId),
        profileId,
      ));
    const drawn = await this.draw(
      source,
      strokes,
      cropped ? 'cropped' : 'preview',
    );
    return { cutout: String(drawn.cutout) };
  }

  /** Replaces the closet picture. No strokes means back to the automatic one. */
  async save(
    garmentId: string,
    profileId: string,
    strokes: CutoutStrokeDto[],
    wantedZoom?: number,
  ): Promise<{ garment: Garment }> {
    checkPoints(strokes);
    const garment = await this.garment(garmentId, profileId);
    const zoom = Math.round((wantedZoom ?? savedZoom(garment)) * 100) / 100;
    const source = await this.source(garment, profileId);
    const drawn = await this.draw(source, strokes, 'final');
    // Before the picture is replaced, or an old piece could never go back.
    if (!source.stored) {
      await this.store(garmentId, profileId, source);
    }
    const path = ownCutoutPath(garment, profileId);
    const url = await this.supabase.uploadWardrobeCutout(
      path,
      Buffer.from(String(drawn.cutout_base64), 'base64'),
      drawn.cutout_mime === 'image/png' ? 'image/png' : 'image/webp',
    );
    const updated = await this.supabase.updateGarment(garmentId, profileId, {
      // The path stays, because outfits and try-ons point at it. Phones keep a
      // picture for a year, so the changed one needs a new address. The size
      // travels with it, so every outfit that shows the picture has it too.
      cutout_url: `${url.split('?')[0]}?v=${Date.now().toString(36)}${zoom === 1 ? '' : `&z=${zoom}`}`,
      cutout_source: source.hasPhoto ? 'photo' : 'cutout',
      cutout_edits:
        strokes.length || zoom !== 1 ? { version: 1, strokes, zoom } : null,
      cutout_changed: strokes.length ? Number(drawn.changed) || 0 : null,
      cutout_edited_at: strokes.length ? new Date().toISOString() : null,
    });
    return { garment: updated };
  }

  private async garment(id: string, profileId: string): Promise<Garment> {
    const garment = await this.supabase.findGarment(id, profileId);
    if (!garment) {
      this.sources.delete(`${profileId}/${id}`);
      throw new NotFoundException('This piece is no longer in your closet.');
    }
    return garment;
  }

  private known(id: string, profileId: string): Source | null {
    const known = this.sources.get(`${profileId}/${id}`);
    if (!known || known.until < Date.now()) {
      return null;
    }
    known.until = Date.now() + KEEP_MS;
    return known;
  }

  private async source(garment: Garment, profileId: string): Promise<Source> {
    const id = String(garment.id);
    const known = this.known(id, profileId);
    if (known) {
      return known;
    }
    const kept = garment.cutout_source;
    if (kept === 'photo' || kept === 'cutout') {
      const data = await this.supabase.downloadOriginal(
        originalPath(id, profileId),
      );
      return this.remember(id, profileId, data, kept === 'photo', true);
    }
    const data = await this.supabase.downloadWardrobeCutout(
      ownCutoutPath(garment, profileId),
    );
    return this.remember(id, profileId, data, false, false);
  }

  private remember(
    id: string,
    profileId: string,
    data: Buffer,
    hasPhoto: boolean,
    stored: boolean,
  ): Source {
    const key = `${profileId}/${id}`;
    const source = { data, hasPhoto, stored, until: Date.now() + KEEP_MS };
    this.sources.delete(key);
    this.sources.set(key, source);
    while (this.sources.size > KEEP_SOURCES) {
      this.sources.delete(this.sources.keys().next().value as string);
    }
    return source;
  }

  private async store(id: string, profileId: string, source: Source) {
    await this.supabase.uploadOriginal(
      originalPath(id, profileId),
      source.data,
    );
    source.stored = true;
  }

  private async draw(
    source: Source,
    strokes: CutoutStrokeDto[],
    want: 'open' | 'preview' | 'cropped' | 'final',
  ): Promise<Record<string, unknown>> {
    const mlUrl = (
      process.env.CLOSETTE_GARMENT_ML_URL?.trim() || DEFAULT_ML_URL
    ).replace(/\/$/, '');
    const form = new FormData();
    form.append(
      'source',
      new Blob([new Uint8Array(source.data)], { type: 'image/webp' }),
      'source.webp',
    );
    form.append('strokes', JSON.stringify(strokes));
    form.append('has_photo', String(source.hasPhoto));
    form.append('want', want);

    let response: Response;
    let body: Record<string, unknown>;
    try {
      response = await fetch(`${mlUrl}/v1/garments/cutout-edit`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      body = (await response.json()) as Record<string, unknown>;
    } catch (error) {
      this.logger.warn(`cutout-edit failed: ${messageOf(error)}`);
      throw new ServiceUnavailableException({
        message: 'The garment service is not answering. Start it, then try again.',
        code: 'garment_service_down',
      });
    }
    if (response.ok) {
      return body;
    }
    if (response.status === 422 && body.error === 'nothing_left') {
      throw new UnprocessableEntityException({
        message: String(body.message),
        code: 'nothing_left',
      });
    }
    this.logger.warn(
      `cutout-edit returned ${response.status}: ${String(body.message ?? body.error ?? '')}`,
    );
    throw new ServiceUnavailableException({
      message:
        response.status === 404
          ? 'The garment service is older than the app. Update and restart it.'
          : 'This cutout could not be drawn. Try again.',
      code: 'cutout_edit_failed',
    });
  }
}

function originalPath(garmentId: string, profileId: string): string {
  return `${profileId}/${garmentId}.webp`;
}

/** The stored path, only if it is in the user's own folder: the row is theirs to edit. */
function ownCutoutPath(garment: Garment, profileId: string): string {
  const path = garment.cutout_path;
  if (
    typeof path !== 'string' ||
    !path.startsWith(`${profileId}/`) ||
    path.includes('..')
  ) {
    throw new BadRequestException('This piece has no picture to fix.');
  }
  return path;
}

function savedStrokes(garment: Garment): CutoutStrokeDto[] {
  const edits = garment.cutout_edits as { strokes?: unknown } | null;
  const strokes = garment.cutout_source ? edits?.strokes : null;
  return Array.isArray(strokes) ? (strokes as CutoutStrokeDto[]) : [];
}

function savedZoom(garment: Garment): number {
  const edits = garment.cutout_edits as { zoom?: unknown } | null;
  const zoom = edits?.zoom;
  return typeof zoom === 'number' && zoom >= 0.5 && zoom <= 2.5 ? zoom : 1;
}

function checkPoints(strokes: CutoutStrokeDto[]) {
  const good = strokes.every((stroke) =>
    stroke.points.every(
      (point) =>
        Array.isArray(point) &&
        point.length === 2 &&
        point.every((value) => Number.isFinite(value) && value >= -1 && value <= 2),
    ),
  );
  if (!good) {
    throw new BadRequestException('points must be [x, y] pairs from 0 to 1.');
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
