import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { TryOnPieceDto } from './dto/tryon.dto';
import {
  encodeLook,
  isOldLook,
  lookPath,
  shrinkPhoto,
  thumbPath,
} from './look-image';
import {
  CLOTH_TYPE_BY_SLOT,
  ResolvedPiece,
  orderForTryOn,
  outfitProblem,
  outfitSignature,
  resumePoint,
  slotForClosetGarment,
  slotForProductCategory,
  stepCacheKeys,
} from './tryon-plan';
import {
  TryOnWorkerClient,
  TryOnWorkerError,
  type WorkerInfo,
  type WorkerRole,
} from './tryon-worker.client';

export const TRYON_PHOTOS_BUCKET = 'tryon-photos';
export const TRYON_RESULTS_BUCKET = 'tryon-results';
export const BOTH_OFFLINE_MESSAGE =
  'New looks are paused right now. Your saved looks still work.';
const BRAND_IMAGES_BUCKET = 'brand-product-images';
const SIGNED_URL_SECONDS = 60 * 60;
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
/** File names change with their content, so phones can keep them for good. */
const CACHE_SECONDS = '31536000';

type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

type JobRow = {
  id: string;
  user_id: string;
  status: JobStatus;
  pieces: ResolvedPiece[];
  person_photo_path: string;
  total_steps: number;
  completed_steps: number;
  result_path: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
};

export type TryOnPieceView = {
  source: 'closet' | 'shop';
  id: string;
  slot: ResolvedPiece['slot'];
  name: string;
  imageUrl: string | null;
  brandId: string | null;
  brandName: string | null;
  price: number | null;
};

export type TryOnJobView = {
  id: string;
  status: JobStatus;
  totalSteps: number;
  completedSteps: number;
  /** The piece being added right now, while running. */
  currentPiece: TryOnPieceView | null;
  pieces: TryOnPieceView[];
  resultUrl: string | null;
  /** A small copy for lists. Null for looks that don't have one yet. */
  thumbUrl: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

type UploadedPhoto = { buffer: Buffer; mimetype: string; size: number };

function titleCase(value: string) {
  return value
    .split(/[-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

@Injectable()
export class TryOnService implements OnModuleInit {
  private readonly logger = new Logger(TryOnService.name);
  /** One GPU: jobs run one after another, in the order they were created. */
  private queue: Promise<void> = Promise.resolve();
  /** Old looks being converted, so two requests don't convert the same one. */
  private readonly converting = new Set<string>();

  constructor(
    private readonly supabase: SupabaseService,
    private readonly worker: TryOnWorkerClient,
  ) {}

  private get client() {
    return this.supabase.getClient();
  }

  /** Jobs live in memory while they run; a restart loses them, so close them out. */
  async onModuleInit() {
    const { error } = await this.client
      .from('tryon_jobs')
      .update({
        status: 'failed',
        error: 'Interrupted by a server restart. Try again.',
        finished_at: new Date().toISOString(),
      })
      .in('status', ['queued', 'running']);
    if (error) {
      this.logger.warn(
        `Could not close interrupted try-on jobs: ${error.message}`,
      );
    }
  }

  // ---------------------------------------------------------------- photo

  async getPhoto(userId: string) {
    const path = await this.photoPath(userId);
    return {
      hasPhoto: Boolean(path),
      photoUrl: path ? await this.signedUrl(TRYON_PHOTOS_BUCKET, path) : null,
    };
  }

  async setPhoto(userId: string, file: UploadedPhoto | undefined) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Choose a photo to upload.');
    }
    if (!PHOTO_TYPES.has(file.mimetype)) {
      throw new BadRequestException('Use a JPEG, PNG or WebP photo.');
    }
    const photo = await shrinkPhoto(file.buffer).catch(() => {
      throw new BadRequestException(
        "That photo couldn't be read. Try another one.",
      );
    });

    const previous = await this.photoPath(userId);
    // A new file name per upload, so cached try-ons of the old photo are never reused.
    const path = `${userId}/${Date.now()}.webp`;
    const { error: uploadError } = await this.client.storage
      .from(TRYON_PHOTOS_BUCKET)
      .upload(path, photo, {
        contentType: 'image/webp',
        cacheControl: CACHE_SECONDS,
        upsert: false,
      });
    if (uploadError) {
      throw new InternalServerErrorException(
        `Could not store the photo: ${uploadError.message}`,
      );
    }

    const { error } = await this.client
      .from('users')
      .update({ tryon_photo_path: path })
      .eq('id', userId);
    if (error) {
      throw new InternalServerErrorException(
        `Could not save the photo: ${error.message}`,
      );
    }

    if (previous && previous !== path) {
      await this.client.storage.from(TRYON_PHOTOS_BUCKET).remove([previous]);
    }
    return {
      hasPhoto: true,
      photoUrl: await this.signedUrl(TRYON_PHOTOS_BUCKET, path),
    };
  }

  async deletePhoto(userId: string) {
    const previous = await this.photoPath(userId);
    const { error } = await this.client
      .from('users')
      .update({ tryon_photo_path: null })
      .eq('id', userId);
    if (error) {
      throw new InternalServerErrorException(
        `Could not remove the photo: ${error.message}`,
      );
    }
    if (previous) {
      await this.client.storage.from(TRYON_PHOTOS_BUCKET).remove([previous]);
    }
    return { hasPhoto: false, photoUrl: null };
  }

  private async photoPath(userId: string): Promise<string | null> {
    const { data, error } = await this.client
      .from('users')
      .select('tryon_photo_path')
      .eq('id', userId)
      .maybeSingle();
    if (error) {
      throw new InternalServerErrorException(error.message);
    }
    const path = (data as { tryon_photo_path?: string | null } | null)
      ?.tryon_photo_path;
    return path || null;
  }

  // ---------------------------------------------------------------- jobs

  async createJob(
    userId: string,
    requested: TryOnPieceDto[],
  ): Promise<TryOnJobView> {
    const personPhotoPath = await this.photoPath(userId);
    if (!personPhotoPath) {
      throw new BadRequestException('Add a full-body photo first.');
    }

    const { data: active, error: activeError } = await this.client
      .from('tryon_jobs')
      .select('id')
      .eq('user_id', userId)
      .in('status', ['queued', 'running'])
      .limit(1);
    if (activeError) {
      throw new InternalServerErrorException(activeError.message);
    }
    if (active?.length) {
      throw new ConflictException(
        'Your last look is still being made. Wait for it to finish.',
      );
    }

    const pieces = orderForTryOn(await this.resolvePieces(userId, requested));
    const problem = outfitProblem(pieces.map((piece) => piece.slot));
    if (problem) {
      throw new BadRequestException(problem);
    }

    const { data, error } = await this.client
      .from('tryon_jobs')
      .insert({
        user_id: userId,
        status: 'queued',
        pieces,
        person_photo_path: personPhotoPath,
        total_steps: pieces.length,
        completed_steps: 0,
      })
      .select('*')
      .single<JobRow>();
    if (error || !data) {
      throw new InternalServerErrorException(
        `Could not start the try-on: ${error?.message}`,
      );
    }

    const job = data;
    this.queue = this.queue
      .then(() => this.process(job.id))
      .catch((failure) =>
        this.logger.error(`Try-on queue error: ${String(failure)}`),
      );
    return this.toView(job);
  }

  async getJob(userId: string, jobId: string): Promise<TryOnJobView> {
    const { data, error } = await this.client
      .from('tryon_jobs')
      .select('*')
      .eq('id', jobId)
      .eq('user_id', userId)
      .maybeSingle<JobRow>();
    if (error) {
      throw new InternalServerErrorException(error.message);
    }
    if (!data) {
      throw new NotFoundException('This try-on does not exist.');
    }
    return this.toView(data);
  }

  /** The try-on gallery: the user's finished looks, newest first. */
  async listJobs(userId: string, limit = 20): Promise<TryOnJobView[]> {
    const { data, error } = await this.client
      .from('tryon_jobs')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'succeeded')
      .order('created_at', { ascending: false })
      .limit(Math.min(Math.max(limit, 1), 50));
    if (error) {
      throw new InternalServerErrorException(error.message);
    }
    const rows = (data ?? []) as JobRow[];
    this.convertOldLooks(rows);
    return this.toViews(rows);
  }

  private async resolvePieces(
    userId: string,
    requested: TryOnPieceDto[],
  ): Promise<ResolvedPiece[]> {
    const closetIds = requested
      .filter((piece) => piece.source === 'closet')
      .map((piece) => piece.id);
    const shopIds = requested
      .filter((piece) => piece.source === 'shop')
      .map((piece) => piece.id);
    const resolved = new Map<string, ResolvedPiece>();

    if (closetIds.length) {
      const { data, error } = await this.client
        .from('garments')
        .select('id, category, subcategory, cutout_path, cutout_url')
        .eq('profile_id', userId)
        .in('id', closetIds);
      if (error) {
        throw new InternalServerErrorException(error.message);
      }
      for (const row of (data ?? []) as Array<Record<string, string | null>>) {
        const slot = slotForClosetGarment(row.category, row.subcategory);
        const name = titleCase(
          row.subcategory ?? row.category ?? 'Closet piece',
        );
        if (!slot) {
          throw new BadRequestException(
            `${name} can't be tried on yet. Pick a top, bottom, dress or outer layer.`,
          );
        }
        resolved.set(`closet:${row.id}`, {
          source: 'closet',
          id: row.id as string,
          slot,
          name,
          imageBucket: this.supabase.getWardrobeImagesBucket(),
          imagePath: row.cutout_path as string,
          imageUrl: row.cutout_url ?? null,
          brandId: null,
          brandName: null,
          price: null,
        });
      }
    }

    if (shopIds.length) {
      const { data, error } = await this.client
        .from('brand_products')
        .select(
          'id, name, category, image_path, price, brand_id, is_active, photo_status, brands!inner(name, is_active)',
        )
        .in('id', shopIds);
      if (error) {
        throw new InternalServerErrorException(error.message);
      }
      type ProductRow = {
        id: string;
        name: string;
        category: string | null;
        image_path: string | null;
        price: number | string | null;
        brand_id: string;
        is_active: boolean;
        photo_status: string;
        brands:
          | { name: string; is_active: boolean }
          | Array<{ name: string; is_active: boolean }>
          | null;
      };
      for (const row of (data ?? []) as ProductRow[]) {
        const brand = Array.isArray(row.brands) ? row.brands[0] : row.brands;
        if (
          !row.is_active ||
          row.photo_status !== 'approved' ||
          !brand?.is_active
        ) {
          continue; // Treated as missing below.
        }
        const slot = slotForProductCategory(row.category);
        if (!slot) {
          throw new BadRequestException(
            `${row.name} can't be tried on yet. Pick a top, bottom, dress or outer layer.`,
          );
        }
        if (!row.image_path) {
          throw new BadRequestException(
            `${row.name}'s photo hasn't been checked yet, so it can't be tried on.`,
          );
        }
        resolved.set(`shop:${row.id}`, {
          source: 'shop',
          id: row.id,
          slot,
          name: row.name,
          imageBucket: BRAND_IMAGES_BUCKET,
          imagePath: row.image_path,
          imageUrl: this.client.storage
            .from(BRAND_IMAGES_BUCKET)
            .getPublicUrl(row.image_path).data.publicUrl,
          brandId: row.brand_id,
          brandName: brand.name,
          price: row.price == null ? null : Number(row.price),
        });
      }
    }

    return requested.map((piece) => {
      const match = resolved.get(`${piece.source}:${piece.id}`);
      if (!match) {
        throw new NotFoundException(
          piece.source === 'closet'
            ? 'One of the closet pieces is no longer in your closet.'
            : 'One of the shop pieces is no longer available.',
        );
      }
      return match;
    });
  }

  // ---------------------------------------------------------------- worker

  private async process(jobId: string): Promise<void> {
    const { data, error } = await this.client
      .from('tryon_jobs')
      .select('*')
      .eq('id', jobId)
      .maybeSingle<JobRow>();
    if (error || !data) {
      this.logger.error(`Try-on job ${jobId} vanished before it ran.`);
      return;
    }
    const job = data;

    try {
      // Reuse an identical look already made by either worker, even when both
      // workers are offline.
      const existing = await this.findExistingLook(job);
      if (existing) {
        await this.updateJob(job.id, {
          status: 'succeeded',
          completed_steps: job.pieces.length,
          result_path: existing.result_path,
          engine: existing.engine,
          model_version: existing.model_version,
          worker: existing.worker,
          finished_at: new Date().toISOString(),
        });
        return;
      }

      const chosen = await this.worker.selectWorker();
      if (!chosen) {
        await this.updateJob(job.id, {
          status: 'failed',
          error: BOTH_OFFLINE_MESSAGE,
          finished_at: new Date().toISOString(),
        });
        return;
      }

      let resultPath: string | null;
      try {
        resultPath = await this.runLookOnWorker(job, chosen);
      } catch (failure) {
        const canFailover =
          chosen.role === 'main' &&
          failure instanceof TryOnWorkerError &&
          failure.retriable;
        if (!canFailover) {
          throw failure;
        }
        this.logger.warn(
          `Main try-on worker stopped on job ${job.id}; restarting once on backup: ${failure.message}`,
        );
        const backup = await this.worker.probeReady('backup');
        if (!backup) {
          throw new TryOnWorkerError(BOTH_OFFLINE_MESSAGE, false);
        }
        resultPath = await this.runLookOnWorker(job, backup);
      }

      await this.updateJob(job.id, {
        status: 'succeeded',
        completed_steps: job.pieces.length,
        result_path: resultPath,
        finished_at: new Date().toISOString(),
      });
    } catch (failure) {
      const message =
        failure instanceof TryOnWorkerError
          ? failure.message
          : 'Something went wrong while making your look. Try again.';
      this.logger.error(`Try-on job ${job.id} failed: ${String(failure)}`);
      await this.updateJob(job.id, {
        status: 'failed',
        error: message,
        finished_at: new Date().toISOString(),
      });
    }
  }

  private async findExistingLook(job: JobRow): Promise<{
    result_path: string;
    engine: string | null;
    model_version: string | null;
    worker: WorkerRole | null;
  } | null> {
    const { data, error } = await this.client
      .from('tryon_jobs')
      .select('pieces, result_path, engine, model_version, worker')
      .eq('user_id', job.user_id)
      .eq('status', 'succeeded')
      .eq('person_photo_path', job.person_photo_path)
      .eq('total_steps', job.pieces.length)
      .not('result_path', 'is', null)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error || !data?.length) {
      return null;
    }
    const target = outfitSignature(job.person_photo_path, job.pieces);
    type ExistingRow = {
      pieces: ResolvedPiece[] | null;
      result_path: string | null;
      engine: string | null;
      model_version: string | null;
      worker: WorkerRole | null;
    };
    for (const row of data as ExistingRow[]) {
      if (!row.result_path || !Array.isArray(row.pieces)) continue;
      if (outfitSignature(job.person_photo_path, row.pieces) === target) {
        return {
          result_path: row.result_path,
          engine: row.engine ?? null,
          model_version: row.model_version ?? null,
          worker: row.worker ?? null,
        };
      }
    }
    return null;
  }

  /** Runs every step of a look on a single worker so results never mix. */
  private async runLookOnWorker(
    job: JobRow,
    info: WorkerInfo,
  ): Promise<string | null> {
    await this.updateJob(job.id, {
      status: 'running',
      completed_steps: 0,
      engine: info.engine,
      model_version: info.version,
      worker: info.role,
    });

    const modelVersion = `${info.engine}:${info.version}`;
    const keys = stepCacheKeys(job.person_photo_path, job.pieces, modelVersion);
    const { data: hits, error: cacheError } = await this.client
      .from('tryon_cache')
      .select('key, result_path')
      .in('key', keys);
    if (cacheError) {
      throw new Error(cacheError.message);
    }
    const cached = new Map(
      ((hits ?? []) as Array<{ key: string; result_path: string }>).map(
        (hit) => [hit.key, hit.result_path],
      ),
    );
    const { startIndex, cachedPath } = resumePoint(keys, cached);

    let resultPath = cachedPath;
    if (startIndex > 0) {
      await this.updateJob(job.id, { completed_steps: startIndex });
    }

    if (startIndex < keys.length) {
      // Everything is fetched at once, and each step is stored while the next
      // one is made, so a slow connection doesn't hold up the GPU.
      const [start, ...garments] = await Promise.all([
        cachedPath
          ? this.download(TRYON_RESULTS_BUCKET, cachedPath)
          : this.download(TRYON_PHOTOS_BUCKET, job.person_photo_path),
        ...job.pieces
          .slice(startIndex)
          .map((piece) => this.download(piece.imageBucket, piece.imagePath)),
      ]);
      let current = start;
      const earlierSteps: Promise<unknown>[] = [];

      for (let index = startIndex; index < keys.length; index += 1) {
        current = await this.worker.step(
          current,
          garments[index - startIndex],
          CLOTH_TYPE_BY_SLOT[job.pieces[index].slot],
          info.role,
        );
        const stored = this.storeStep(job.user_id, keys[index], current);
        if (index < keys.length - 1) {
          // Only the cache depends on these; the look doesn't.
          earlierSteps.push(
            stored.catch((failure) =>
              this.logger.warn(`Step not cached: ${String(failure)}`),
            ),
          );
          await this.updateJob(job.id, { completed_steps: index + 1 });
        } else {
          resultPath = await stored;
        }
      }
      await Promise.all(earlierSteps);
    }

    return resultPath;
  }

  /** Saves one finished step, with its small copy, and remembers it. */
  private async storeStep(
    userId: string,
    key: string,
    image: Buffer,
  ): Promise<string> {
    const path = lookPath(userId, key);
    await this.uploadLook(path, image);
    const { error } = await this.client
      .from('tryon_cache')
      .upsert(
        { key, user_id: userId, result_path: path },
        { onConflict: 'key' },
      );
    if (error) {
      this.logger.warn(`Could not cache ${path}: ${error.message}`);
    }
    return path;
  }

  private async uploadLook(path: string, image: Buffer): Promise<void> {
    const { full, thumb } = await encodeLook(image);
    const bucket = this.client.storage.from(TRYON_RESULTS_BUCKET);
    const options = {
      contentType: 'image/webp',
      cacheControl: CACHE_SECONDS,
      upsert: true,
    };
    const uploads = await Promise.all([
      bucket.upload(path, full, options),
      bucket.upload(thumbPath(path), thumb, options),
    ]);
    const failed = uploads.find((upload) => upload.error);
    if (failed?.error) {
      throw new Error(`Could not store the result: ${failed.error.message}`);
    }
  }

  /**
   * Looks made before WebP are converted in the background the first time the
   * gallery lists them. The PNG stays, because a phone may still be loading it.
   */
  private convertOldLooks(rows: JobRow[]): void {
    const paths = [
      ...new Set(
        rows
          .map((row) => row.result_path)
          .filter((path): path is string => Boolean(path && isOldLook(path))),
      ),
    ].filter((path) => !this.converting.has(path));
    if (!paths.length) return;
    paths.forEach((path) => this.converting.add(path));
    void (async () => {
      for (const path of paths) {
        try {
          const next = path.replace(/\.png$/, '.webp');
          await this.uploadLook(
            next,
            await this.download(TRYON_RESULTS_BUCKET, path),
          );
          for (const table of ['tryon_cache', 'tryon_jobs']) {
            const { error } = await this.client
              .from(table)
              .update({ result_path: next })
              .eq('result_path', path);
            if (error) throw new Error(error.message);
          }
        } catch (failure) {
          this.logger.warn(`Could not convert ${path}: ${String(failure)}`);
        } finally {
          this.converting.delete(path);
        }
      }
    })();
  }

  private async updateJob(jobId: string, patch: Record<string, unknown>) {
    const { error } = await this.client
      .from('tryon_jobs')
      .update(patch)
      .eq('id', jobId);
    if (error) {
      this.logger.warn(
        `Could not update try-on job ${jobId}: ${error.message}`,
      );
    }
  }

  private async download(bucket: string, path: string): Promise<Buffer> {
    const { data, error } = await this.client.storage
      .from(bucket)
      .download(path);
    if (error || !data) {
      throw new Error(
        `Could not read ${bucket}/${path}: ${error?.message ?? 'empty file'}`,
      );
    }
    return Buffer.from(await data.arrayBuffer());
  }

  // ---------------------------------------------------------------- views

  private async signedUrl(
    bucket: string,
    path: string,
  ): Promise<string | null> {
    const { data, error } = await this.client.storage
      .from(bucket)
      .createSignedUrl(path, SIGNED_URL_SECONDS);
    if (error) {
      this.logger.warn(`Could not sign ${bucket}/${path}: ${error.message}`);
      return null;
    }
    return data?.signedUrl ?? null;
  }

  private async signedUrls(
    bucket: string,
    paths: string[],
  ): Promise<Map<string, string>> {
    if (!paths.length) return new Map();
    const { data, error } = await this.client.storage
      .from(bucket)
      .createSignedUrls(paths, SIGNED_URL_SECONDS);
    if (error) {
      this.logger.warn(`Could not sign ${bucket} results: ${error.message}`);
      return new Map();
    }
    return new Map(
      (data ?? [])
        .filter((entry) => entry.path && entry.signedUrl)
        .map((entry) => [entry.path as string, entry.signedUrl as string]),
    );
  }

  private async toView(row: JobRow): Promise<TryOnJobView> {
    return (await this.toViews([row]))[0];
  }

  private async toViews(rows: JobRow[]): Promise<TryOnJobView[]> {
    const paths = rows.flatMap((row) => {
      if (row.status !== 'succeeded' || !row.result_path) return [];
      return isOldLook(row.result_path)
        ? [row.result_path]
        : [row.result_path, thumbPath(row.result_path)];
    });
    const urls = await this.signedUrls(TRYON_RESULTS_BUCKET, [
      ...new Set(paths),
    ]);
    return rows.map((row) => {
      const path = row.result_path;
      return this.toViewSync(
        row,
        path ? (urls.get(path) ?? null) : null,
        path && !isOldLook(path) ? (urls.get(thumbPath(path)) ?? null) : null,
      );
    });
  }

  private toViewSync(
    row: JobRow,
    resultUrl: string | null,
    thumbUrl: string | null,
  ): TryOnJobView {
    const pieces = (row.pieces ?? []).map((piece) => ({
      source: piece.source,
      id: piece.id,
      slot: piece.slot,
      name: piece.name,
      imageUrl: piece.imageUrl,
      brandId: piece.brandId,
      brandName: piece.brandName,
      price: piece.price,
    }));
    return {
      id: row.id,
      status: row.status,
      totalSteps: row.total_steps,
      completedSteps: row.completed_steps,
      currentPiece:
        row.status === 'running' && row.completed_steps < pieces.length
          ? pieces[row.completed_steps]
          : null,
      pieces,
      resultUrl,
      thumbUrl,
      error: row.error,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    };
  }
}
