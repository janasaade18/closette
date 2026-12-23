import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import sharp from 'sharp';
import { SupabaseService } from '../supabase/supabase.service';
import { LinkedPhotoError, downloadLinkedPhoto } from './linked-photo';

const BUCKET = 'brand-product-images';
/** Brands can only write inside their own folder, so they can't swap these. */
const CHECKED_FOLDER = 'checked';
const EVERY_MS = 10_000;
const PER_ROUND = 10;
const CHECK_TIMEOUT_MS = 120_000;
/** Longest side of our copy: sharp on a phone, quick on a slow connection. */
const PHOTO_MAX = 1600;
const CACHE_SECONDS = '31536000';
const RETRY_AFTER_MS = [60_000, 5 * 60_000, 30 * 60_000];
const DEFAULT_ML_URL = 'http://127.0.0.1:8090';

type Note = { code: string; message: string };

type ProductRow = {
  id: string;
  category: string | null;
  image_path: string | null;
  image_url: string | null;
  photo_status: string;
  photo_decided_by: string | null;
  photo_source_url: string | null;
  subcategory: string | null;
  primary_color: string | null;
  details_detected: boolean;
  corrected_fields: string[] | null;
};

type CheckReply = {
  status: 'approved' | 'rejected' | 'review';
  reasons: Note[];
  tips: Note[];
  details: {
    subcategory: string | null;
    sure: boolean;
    color: {
      primary?: { name?: string } | null;
      secondary?: Array<{ name?: string }> | null;
    } | null;
    pattern: { primary?: string } | null;
  } | null;
};

/** The garment service isn't running, so nothing can be checked right now. */
class CheckerOffline extends Error {}

const COLUMNS =
  'id, category, image_path, image_url, photo_status, photo_decided_by, photo_source_url, subcategory, primary_color, details_detected, corrected_fields';

/**
 * Checks product photos in the background. The portal only saves the product;
 * this finds the ones waiting, so a product added while this server or the
 * garment service is off is checked as soon as both are running.
 */
@Injectable()
export class ProductPhotoService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProductPhotoService.name);
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastProblem = '';
  /** Products that failed because of the connection: when to try again. */
  private readonly failures = new Map<
    string,
    { count: number; next: number }
  >();
  private readonly mlUrl: string;
  private readonly enabled: boolean;

  constructor(
    private readonly supabase: SupabaseService,
    config: ConfigService,
  ) {
    this.mlUrl = (
      config.get<string>('CLOSETTE_GARMENT_ML_URL')?.trim() || DEFAULT_ML_URL
    ).replace(/\/$/, '');
    this.enabled = config.get<string>('PRODUCT_PHOTO_CHECK') !== 'off';
  }

  onModuleInit() {
    if (!this.enabled) return;
    this.timer = setInterval(() => void this.round(), EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Checks what is waiting. Never throws; a problem is logged once. */
  async round(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const row of await this.waiting()) {
        await this.checkSafely(row);
      }
      this.lastProblem = '';
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      if (problem !== this.lastProblem) {
        this.logger.warn(`Product photos are waiting: ${problem}`);
        this.lastProblem = problem;
      }
    } finally {
      this.busy = false;
    }
  }

  private async waiting(): Promise<ProductRow[]> {
    const now = Date.now();
    const resting = [...this.failures]
      .filter(([, failure]) => failure.next > now)
      .map(([id]) => id);
    let query = this.supabase
      .getClient()
      .from('brand_products')
      .select(COLUMNS)
      .or('photo_status.eq.pending,photo_check_requested.is.true')
      // A product without a photo has nothing to check yet.
      .or('image_path.not.is.null,image_url.not.is.null');
    if (resting.length) query = query.not('id', 'in', `(${resting.join(',')})`);
    const { data, error } = await query
      // New products first, then the older ones an admin asked to check again.
      .order('photo_check_requested', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(PER_ROUND);
    if (error) throw new Error(error.message);
    return data ?? [];
  }

  private async checkSafely(row: ProductRow): Promise<void> {
    try {
      await this.check(row);
      this.failures.delete(row.id);
    } catch (error) {
      if (error instanceof CheckerOffline) throw error;
      const count = (this.failures.get(row.id)?.count ?? 0) + 1;
      if (row.image_url && count > RETRY_AFTER_MS.length) {
        // Supabase answers, so it's the brand's link that doesn't.
        this.failures.delete(row.id);
        await this.reject(row, {
          code: 'broken_link',
          message: 'The photo link does not open. Upload the photo instead.',
        });
        return;
      }
      const wait = RETRY_AFTER_MS[Math.min(count, RETRY_AFTER_MS.length) - 1];
      this.failures.set(row.id, { count, next: Date.now() + wait });
      this.logger.warn(
        `Could not check product ${row.id}, trying again in ${wait / 60_000} min: ${String(error)}`,
      );
    }
  }

  private async check(row: ProductRow): Promise<void> {
    let original: Buffer;
    try {
      // The app shows the link when there is one, so that's the photo to check.
      original = row.image_url
        ? await downloadLinkedPhoto(row.image_url)
        : await this.download(row.image_path as string);
    } catch (error) {
      if (!(error instanceof LinkedPhotoError)) throw error;
      await this.reject(row, { code: 'broken_link', message: error.message });
      return;
    }

    let photo: Buffer;
    try {
      photo = await sharp(original)
        .rotate()
        .resize({
          width: PHOTO_MAX,
          height: PHOTO_MAX,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .flatten({ background: '#ffffff' })
        .webp({ quality: 88 })
        .toBuffer();
    } catch {
      await this.reject(row, {
        code: 'unreadable',
        message: "We couldn't open this photo. Use a JPEG, PNG or WebP.",
      });
      return;
    }

    const reply = await this.ask(photo, row.category);
    const path = await this.keepCopy(row.id, photo);
    await this.save(row, {
      photo_status: reply.status,
      photo_reasons: reply.reasons,
      photo_tips: reply.tips,
      image_path: path,
      image_url: null,
      photo_source_url: row.image_url ?? row.photo_source_url,
      ...this.details(row, reply),
    });
    this.logger.log(
      `Product ${row.id}: ${reply.status}${reply.reasons.length ? ` (${reply.reasons.map((reason) => reason.code).join(', ')})` : ''}`,
    );
  }

  private reject(row: ProductRow, reason: Note) {
    return this.save(row, {
      photo_status: 'rejected',
      photo_reasons: [reason],
      photo_tips: [],
    });
  }

  /** Saves the answer, unless the brand changed the photo in the meantime. */
  private async save(row: ProductRow, answer: Record<string, unknown>) {
    let query = this.supabase
      .getClient()
      .from('brand_products')
      .update({
        ...answer,
        photo_checked_at: new Date().toISOString(),
        photo_decided_by: null,
        photo_check_requested: false,
      })
      .eq('id', row.id)
      .eq('photo_status', row.photo_status);
    for (const column of ['image_path', 'image_url', 'category'] as const) {
      const value = row[column];
      query = value === null ? query.is(column, null) : query.eq(column, value);
    }
    const { error } = await query;
    if (error) throw new Error(error.message);
  }

  /** What Muse needs to know. Details that a person typed or corrected are left alone. */
  private details(row: ProductRow, { details }: CheckReply) {
    const typed = Boolean(row.subcategory || row.primary_color);
    if (!details || (typed && !row.details_detected)) return {};
    const corrected = new Set(row.corrected_fields ?? []);
    const patch: Record<string, unknown> = {
      details_detected: true,
      secondary_colors: (details.color?.secondary ?? [])
        .map((color) => color.name)
        .filter((name): name is string => Boolean(name)),
    };
    if (!corrected.has('subcategory')) {
      patch.subcategory = details.sure ? details.subcategory : null;
    }
    if (!corrected.has('primary_color')) {
      patch.primary_color = details.color?.primary?.name ?? null;
    }
    if (!corrected.has('pattern')) {
      patch.pattern =
        details.pattern?.primary === 'unknown'
          ? null
          : (details.pattern?.primary ?? null);
    }
    return patch;
  }

  private async download(path: string): Promise<Buffer> {
    const { data, error } = await this.supabase
      .getClient()
      .storage.from(BUCKET)
      .download(path);
    if (error || !data) {
      throw new Error(`Could not read ${path}: ${error?.message ?? 'empty'}`);
    }
    return Buffer.from(await data.arrayBuffer());
  }

  private async keepCopy(productId: string, photo: Buffer): Promise<string> {
    const name = createHash('sha256').update(photo).digest('hex').slice(0, 20);
    const path = `${CHECKED_FOLDER}/${productId}/${name}.webp`;
    const { error } = await this.supabase
      .getClient()
      .storage.from(BUCKET)
      .upload(path, photo, {
        contentType: 'image/webp',
        cacheControl: CACHE_SECONDS,
        upsert: true,
      });
    if (error) throw new Error(`Could not store the photo: ${error.message}`);
    return path;
  }

  private async ask(
    photo: Buffer,
    category: string | null,
  ): Promise<CheckReply> {
    const form = new FormData();
    form.append(
      'image',
      new Blob([new Uint8Array(photo)], { type: 'image/webp' }),
      'photo.webp',
    );
    if (category) form.append('category', category);
    let response: Response;
    try {
      response = await fetch(`${this.mlUrl}/v1/garments/product-check`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
    } catch {
      throw new CheckerOffline(
        `the garment service at ${this.mlUrl} is not running.`,
      );
    }
    if (response.status === 404) {
      throw new CheckerOffline(
        `the garment service at ${this.mlUrl} is an older version. Restart it.`,
      );
    }
    if (response.status === 503) {
      throw new CheckerOffline('the garment service has no models loaded.');
    }
    const body = (await response.json()) as CheckReply & {
      error?: string;
      message?: string;
    };
    if (response.status >= 400 && response.status < 500) {
      return {
        status: 'rejected',
        reasons: [
          {
            code: body.error ?? 'unreadable',
            message: body.message ?? "We couldn't read this photo.",
          },
        ],
        tips: [],
        details: null,
      };
    }
    if (!response.ok) throw new Error(`product-check: ${response.status}`);
    return body;
  }
}
