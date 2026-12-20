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
  CLOTH_TYPE_BY_SLOT,
  ResolvedPiece,
  orderForTryOn,
  outfitProblem,
  resumePoint,
  slotForClosetGarment,
  slotForProductCategory,
  stepCacheKeys,
} from './tryon-plan';
import { TryOnWorkerClient, TryOnWorkerError } from './tryon-worker.client';

export const TRYON_PHOTOS_BUCKET = 'tryon-photos';
export const TRYON_RESULTS_BUCKET = 'tryon-results';
const BRAND_IMAGES_BUCKET = 'brand-product-images';
const SIGNED_URL_SECONDS = 60 * 60;
const PHOTO_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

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
    const extension = PHOTO_TYPES[file.mimetype];
    if (!extension) {
      throw new BadRequestException('Use a JPEG, PNG or WebP photo.');
    }

    const previous = await this.photoPath(userId);
    // A new file name per upload, so cached try-ons of the old photo are never reused.
    const path = `${userId}/${Date.now()}.${extension}`;
    const { error: uploadError } = await this.client.storage
      .from(TRYON_PHOTOS_BUCKET)
      .upload(path, file.buffer, { contentType: file.mimetype, upsert: false });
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
    const paths = rows
      .map((row) => row.result_path)
      .filter((path): path is string => Boolean(path));
    const urls = await this.signedUrls(TRYON_RESULTS_BUCKET, paths);
    return rows.map((row) =>
      this.toViewSync(
        row,
        row.result_path ? (urls.get(row.result_path) ?? null) : null,
      ),
    );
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
          'id, name, category, image_path, price, brand_id, is_active, brands!inner(name, is_active)',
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
        brands:
          | { name: string; is_active: boolean }
          | Array<{ name: string; is_active: boolean }>
          | null;
      };
      for (const row of (data ?? []) as ProductRow[]) {
        const brand = Array.isArray(row.brands) ? row.brands[0] : row.brands;
        if (!row.is_active || !brand?.is_active) {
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
            `${row.name} has no photo yet, so it can't be tried on.`,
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
      const info = await this.worker.info();
      await this.updateJob(job.id, {
        status: 'running',
        engine: info.engine,
        model_version: info.version,
      });

      const modelVersion = `${info.engine}:${info.version}`;
      const keys = stepCacheKeys(
        job.person_photo_path,
        job.pieces,
        modelVersion,
      );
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
        let current = cachedPath
          ? await this.download(TRYON_RESULTS_BUCKET, cachedPath)
          : await this.download(TRYON_PHOTOS_BUCKET, job.person_photo_path);

        for (let index = startIndex; index < keys.length; index += 1) {
          const piece = job.pieces[index];
          const garment = await this.download(
            piece.imageBucket,
            piece.imagePath,
          );
          current = await this.worker.step(
            current,
            garment,
            CLOTH_TYPE_BY_SLOT[piece.slot],
          );

          const path = `${job.user_id}/${keys[index]}.png`;
          const { error: uploadError } = await this.client.storage
            .from(TRYON_RESULTS_BUCKET)
            .upload(path, current, { contentType: 'image/png', upsert: true });
          if (uploadError) {
            throw new Error(
              `Could not store the result: ${uploadError.message}`,
            );
          }
          await this.client
            .from('tryon_cache')
            .upsert(
              { key: keys[index], user_id: job.user_id, result_path: path },
              { onConflict: 'key' },
            );

          resultPath = path;
          await this.updateJob(job.id, { completed_steps: index + 1 });
        }
      }

      await this.updateJob(job.id, {
        status: 'succeeded',
        completed_steps: keys.length,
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
    const url =
      row.status === 'succeeded' && row.result_path
        ? await this.signedUrl(TRYON_RESULTS_BUCKET, row.result_path)
        : null;
    return this.toViewSync(row, url);
  }

  private toViewSync(row: JobRow, resultUrl: string | null): TryOnJobView {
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
      error: row.error,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    };
  }
}
