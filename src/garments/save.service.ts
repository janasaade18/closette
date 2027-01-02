import {
  BadRequestException,
  GoneException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { readFile, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { SupabaseService } from '../supabase/supabase.service';
import { CutoutService } from './cutout.service';
import { SaveGarmentDto } from './dto/save-garment.dto';
import { MlRunnerService } from './ml-runner.service';

const GARMENT_ROOT = join(process.cwd(), 'ml', 'garment');
const TIMEOUT_MS = 900_000;
/** The warm garment ML service has every model loaded; a save there takes seconds. */
const ML_SERVICE_TIMEOUT_MS = 120_000;
const DEFAULT_ML_URL = 'http://127.0.0.1:8090';

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

type PreparePayload = {
  status: string;
  reason?: string | null;
  /** What to tell the user when the photo is refused. */
  message?: string;
  lighting?: {
    ok: boolean;
    score: number;
    issues: string[];
    guidance: string;
    metrics?: Record<string, number>;
  };
  garments: Array<{
    group?: string | null;
    type?: string | null;
    category?: string | null;
    subcategory?: string | null;
    confidence?: number | null;
    box?: number[] | null;
    color?: unknown;
    pattern?: unknown;
    texture?: unknown;
  }>;
  cutout_path?: string | null;
  /** From the ML service: the cutout file (WebP by default). */
  cutout_base64?: string;
  /** The photo with the automatic cutout as its transparency, kept privately. */
  source_base64?: string;
  /** Older ML service builds sent a PNG here. */
  cutout_png_base64?: string;
  /** image/webp or image/png; missing means PNG. */
  cutout_mime?: string;
  /** birefnet-lite | birefnet-full | segformer-outline */
  cutout_method?: string;
  /** Retake tips: cut_off, busy_background, worn. */
  cutout_warnings?: string[];
  model_version?: string;
  type_model_version?: string;
};

const REFUSED: Record<string, string | undefined> = {
  not_clothing:
    'Haha, very funny. There’s no garment in this photo.',
  not_supported: 'Closette doesn’t add rings. Necklaces and earrings work.',
};

type SaveResult = {
  status: 'saved';
  garment: Record<string, unknown>;
  lighting?: PreparePayload['lighting'];
  cutout_method: string | null;
  cutout_warnings: string[];
};

/** The save request, with the owner taken from the sign-in. */
type OwnedSave = SaveGarmentDto & { profileId: string };

type KnownGarment = Partial<PreparePayload['garments'][number]>;

/** How a piece sits on the body. Only the user knows, so no model reads it. */
const FITS = ['fitted', 'regular', 'oversized'];

const KNOWN_FIELDS = [
  'category',
  'subcategory',
  'confidence',
  'box',
  'color',
  'pattern',
  'texture',
] as const;

@Injectable()
export class SaveGarmentService {
  private readonly logger = new Logger(SaveGarmentService.name);
  /** Saves still running, so a repeated request waits instead of saving twice. */
  private readonly running = new Map<
    string,
    { analysis?: string; result: Promise<SaveResult> }
  >();

  constructor(
    private readonly mlRunner: MlRunnerService,
    private readonly supabase: SupabaseService,
    private readonly cutouts: CutoutService,
  ) {}

  /**
   * Saves one piece. The phone may send the same save more than once (slow
   * Wi-Fi, an iOS retry, a second tap). With `saveId`, repeats return the piece
   * already saved, with the user's latest edits, instead of adding a copy.
   */
  async save(
    file: Express.Multer.File | undefined,
    dto: OwnedSave,
  ): Promise<SaveResult> {
    const saveId = dto.saveId?.toLowerCase();
    if (!saveId || !dto.profileId) {
      return this.saveNew(file, dto, randomUUID());
    }

    const key = `${dto.profileId}:${saveId}`;
    let current = this.running.get(key);
    while (current) {
      const finished = await current.result.catch(() => null);
      if (finished && current.analysis === dto.analysis) {
        return finished;
      }
      // It failed, or the user changed something since: carry on below, unless
      // another repeat got there first.
      current = this.running.get(key);
    }

    const result = this.saveOnce(file, dto, saveId);
    this.running.set(key, { analysis: dto.analysis, result });
    try {
      return await result;
    } finally {
      this.running.delete(key);
    }
  }

  private async saveOnce(
    file: Express.Multer.File | undefined,
    dto: OwnedSave,
    saveId: string,
  ): Promise<SaveResult> {
    const existing = await this.supabase.findGarment(saveId, dto.profileId);
    if (!existing) {
      return this.saveNew(file, dto, saveId);
    }
    const known = this.parseAnalysis(dto.analysis);
    const fit = this.parseFit(dto.analysis);
    const garment = known
      ? await this.supabase.updateGarment(saveId, dto.profileId, {
          category: known.category ?? existing.category,
          subcategory: known.subcategory,
          confidence: known.confidence ?? existing.confidence,
          // A color picked by name has no swatch; keep the stored one if the
          // color itself did not change.
          color: this.sameColor(known.color, existing.color)
            ? existing.color
            : (known.color ?? existing.color),
          pattern: known.pattern ?? existing.pattern,
          texture: known.texture ?? existing.texture,
          ...(fit ? { fit } : {}),
        })
      : existing;
    return {
      status: 'saved',
      garment,
      lighting: existing.lighting as PreparePayload['lighting'],
      cutout_method: null,
      cutout_warnings: [],
    };
  }

  private sameColor(a: unknown, b: unknown): boolean {
    const name = (color: unknown) =>
      (color as { primary?: { name?: string } } | null)?.primary?.name;
    return name(a) !== undefined && name(a) === name(b);
  }

  private async saveNew(
    file: Express.Multer.File | undefined,
    dto: OwnedSave,
    garmentId: string,
  ): Promise<SaveResult> {
    const photo = file?.buffer?.length ? file : null;
    if (!photo && !(dto.photoId && dto.analysis)) {
      throw new BadRequestException('Upload a garment photo as file');
    }
    const extension = photo ? IMAGE_EXTENSIONS[photo.mimetype] : '.jpg';
    if (!extension) {
      throw new BadRequestException('Photo must be jpeg, png, or webp');
    }
    if (!dto.profileId) {
      throw new BadRequestException('profileId is required');
    }

    const known = this.parseAnalysis(dto.analysis);
    const fit = this.parseFit(dto.analysis);
    const directory = await mkdtemp(join(tmpdir(), 'closette-garment-save-'));
    const imagePath = join(directory, `photo${extension}`);
    const cutoutPath = join(directory, 'cutout.png');
    try {
      const prepared =
        (await this.prepareWithMlService(
          photo ?? dto.photoId!,
          extension,
          known,
          dto.k,
        )) ??
        (await this.prepareWithPython(
          photo ?? this.askForPhoto(),
          imagePath,
          cutoutPath,
          dto.k,
        ));

      if (
        prepared.status === 'bad_lighting' ||
        prepared.lighting?.ok === false
      ) {
        throw new UnprocessableEntityException({
          message:
            prepared.lighting?.guidance ||
            'Lighting is too poor to read this garment. Retake the photo.',
          code: 'bad_lighting',
          status: 'bad_lighting',
          lighting: prepared.lighting,
        });
      }
      if (prepared.status !== 'success' || !prepared.garments?.length) {
        throw new UnprocessableEntityException({
          message:
            prepared.message ??
            REFUSED[prepared.reason ?? ''] ??
            'No clear garment was found in this photo. Take it again.',
          code: prepared.reason ?? prepared.status,
          status: prepared.status,
          lighting: prepared.lighting,
        });
      }
      let cutoutBuffer: Buffer;
      const encoded = prepared.cutout_base64 ?? prepared.cutout_png_base64;
      if (encoded) {
        cutoutBuffer = Buffer.from(encoded, 'base64');
      } else if (prepared.cutout_path) {
        cutoutBuffer = await readFile(prepared.cutout_path);
      } else {
        throw new InternalServerErrorException('Cutout was not produced');
      }

      // What the user confirmed on the upload screen wins over a fresh guess.
      const garment = { ...prepared.garments[0], ...(known ?? {}) };
      // The ML service adds the swatch to a color the user picked by name.
      if (this.sameColor(garment.color, prepared.garments[0].color)) {
        garment.color = prepared.garments[0].color;
      }
      const cutoutMime =
        prepared.cutout_mime === 'image/webp' ? 'image/webp' : 'image/png';
      const cutoutExtension = cutoutMime === 'image/webp' ? 'webp' : 'png';
      const storagePath = `${dto.profileId}/${garmentId}.${cutoutExtension}`;
      const [cutoutUrl] = await Promise.all([
        this.supabase.uploadWardrobeCutout(
          storagePath,
          cutoutBuffer,
          cutoutMime,
        ),
        this.supabase.ensureProfile(dto.profileId),
      ]);

      const row = {
        id: garmentId,
        profile_id: dto.profileId,
        category: garment.category ?? garment.group ?? null,
        subcategory: garment.subcategory ?? garment.type ?? null,
        confidence: garment.confidence ?? null,
        color: garment.color ?? null,
        pattern: garment.pattern ?? null,
        texture: garment.texture ?? null,
        bbox: garment.box ?? null,
        cutout_path: storagePath,
        cutout_url: cutoutUrl,
        lighting: prepared.lighting ?? null,
        model_version: prepared.model_version ?? null,
        type_model_version: prepared.type_model_version ?? null,
        ...(fit ? { fit } : {}),
      };

      const saved = await this.supabase.insertGarment(row);
      if (prepared.source_base64) {
        // Not awaited: the piece is saved, and the user shouldn't wait for more.
        void this.cutouts.keepPhoto(
          garmentId,
          dto.profileId,
          Buffer.from(prepared.source_base64, 'base64'),
        );
      }
      if (prepared.cutout_method === 'segformer-outline') {
        this.logger.warn(
          'Cutout used the backup because BiRefNet is not running. `python check_cutout.py` in ml/garment says why.',
        );
      }
      return {
        status: 'saved',
        garment: saved,
        lighting: prepared.lighting,
        cutout_method: prepared.cutout_method ?? null,
        cutout_warnings: prepared.cutout_warnings ?? [],
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  /** The fields the app confirmed, keeping only the ones a garment row uses. */
  private parseAnalysis(raw: string | undefined): KnownGarment | null {
    if (!raw) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BadRequestException('analysis must be JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestException('analysis must be a JSON object');
    }
    const source = parsed as Record<string, unknown>;
    const known: KnownGarment = {};
    for (const field of KNOWN_FIELDS) {
      if (source[field] !== undefined && source[field] !== null) {
        (known as Record<string, unknown>)[field] = source[field];
      }
    }
    if (typeof known.subcategory !== 'string' || !known.subcategory) {
      throw new BadRequestException('analysis.subcategory is required');
    }
    return known;
  }

  /** Call after `parseAnalysis`, which refuses what isn't JSON. */
  private parseFit(raw: string | undefined): string | null {
    const fit = raw ? (JSON.parse(raw) as { fit?: unknown }).fit : null;
    return typeof fit === 'string' && FITS.includes(fit) ? fit : null;
  }

  /** The garment service forgot the photo, so the phone has to send it. */
  private askForPhoto(): never {
    throw new GoneException({
      message: 'Send the photo again.',
      code: 'photo_expired',
    });
  }

  /**
   * Save prep in the warm ML service, or null if it can't be reached. `photo`
   * is the upload, or the id of a photo the service has already read.
   */
  private async prepareWithMlService(
    photo: Express.Multer.File | string,
    extension: string,
    known: KnownGarment | null,
    k?: number,
  ): Promise<PreparePayload | null> {
    const mlUrl = (
      process.env.CLOSETTE_GARMENT_ML_URL?.trim() || DEFAULT_ML_URL
    ).replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ML_SERVICE_TIMEOUT_MS);
    try {
      const form = new FormData();
      if (typeof photo === 'string') {
        form.append('photo_id', photo);
      } else {
        const blob = new Blob([new Uint8Array(photo.buffer)], {
          type: photo.mimetype || 'image/jpeg',
        });
        form.append('image', blob, `photo${extension}`);
      }
      if (known) {
        form.append('known', JSON.stringify(known));
      }
      if (k != null) {
        form.append('k', String(k));
      }
      const response = await fetch(`${mlUrl}/v1/garments/save-prep`, {
        method: 'POST',
        body: form,
        signal: controller.signal,
      });
      if (!response.ok && typeof photo === 'string') {
        return null; // The caller asks the phone for the photo.
      }
      if (!response.ok) {
        this.logger.warn(
          `ML service save-prep returned ${response.status}; using the slow Python fallback.`,
        );
        return null;
      }
      return (await response.json()) as PreparePayload;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `ML service at ${mlUrl} unreachable (${reason}); using the slow Python fallback. ` +
          'Start it with `python -m uvicorn inference.api:app --port 8090` in ml/garment.',
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Cold fallback: a one-off Python process that loads every model itself. */
  private async prepareWithPython(
    file: Express.Multer.File,
    imagePath: string,
    cutoutPath: string,
    k?: number,
  ): Promise<PreparePayload> {
    await writeFile(imagePath, file.buffer);
    const args = [
      '-m',
      'quality.cli',
      imagePath,
      '--mode',
      'prepare',
      '--cutout-out',
      cutoutPath,
    ];
    if (k != null) {
      args.push('--k', String(k));
    }
    const stdout = await this.mlRunner.runPython(
      args,
      GARMENT_ROOT,
      TIMEOUT_MS,
      'Garment save prep timed out',
    );
    return this.parse(stdout);
  }

  private parse(stdout: string): PreparePayload {
    try {
      return JSON.parse(stdout) as PreparePayload;
    } catch {
      throw new InternalServerErrorException('Save prep returned invalid JSON');
    }
  }
}
