import {
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseClient, createClient } from '@supabase/supabase-js';
import {
  createResilientFetch,
  isNetworkFailureMessage,
} from './resilient-fetch';

/** Postgres: a row with this primary key already exists. */
const UNIQUE_VIOLATION = '23505';
/** Private: the photos pieces were cut from. */
const ORIGINALS_BUCKET = 'garment-originals';

@Injectable()
export class SupabaseService {
  private readonly client: SupabaseClient;
  private readonly logger = new Logger(SupabaseService.name);
  /** Profiles already confirmed to exist, so saves skip that round trip. */
  private readonly knownProfiles = new Set<string>();

  constructor(private readonly configService: ConfigService) {
    this.client = createClient(
      this.configService.getOrThrow<string>('SUPABASE_URL'),
      this.configService.getOrThrow<string>('SUPABASE_SERVICE_ROLE_KEY'),
      {
        global: {
          fetch: createResilientFetch(fetch, {
            onGiveUp: (message) => this.logger.warn(message),
          }),
        },
      },
    ) as SupabaseClient;
  }

  /**
   * A 503 with a plain explanation when Supabase could not be reached (slow
   * or dropped internet on this computer), otherwise a 500 as before.
   */
  private failure(action: string, message: string) {
    if (isNetworkFailureMessage(message)) {
      return new ServiceUnavailableException({
        message: `${action}: this server could not reach Supabase. Check the internet connection on the computer running the API, then try again.`,
        code: 'supabase_unreachable',
      });
    }
    return new InternalServerErrorException(`${action}: ${message}`);
  }

  getClient(): SupabaseClient {
    return this.client;
  }

  getWardrobeImagesBucket(): string {
    return (
      this.configService.get<string>('SUPABASE_WARDROBE_IMAGES_BUCKET') ??
      'wardrobe-images'
    );
  }

  /** Uploading to the same path again replaces the file, so a retry is safe. */
  async uploadWardrobeCutout(
    path: string,
    buffer: Buffer,
    contentType = 'image/png',
  ): Promise<string> {
    const bucket = this.getWardrobeImagesBucket();
    const { error } = await this.client.storage
      .from(bucket)
      .upload(path, buffer, {
        contentType,
        // Each garment has its own path and its cutout never changes, so phones
        // can keep it for a year instead of downloading it again.
        cacheControl: '31536000',
        upsert: true,
      });

    if (error) {
      throw this.failure('Failed to store wardrobe cutout', error.message);
    }

    const { data } = this.client.storage.from(bucket).getPublicUrl(path);
    return data.publicUrl;
  }

  async downloadWardrobeCutout(path: string): Promise<Buffer> {
    return this.download(this.getWardrobeImagesBucket(), path);
  }

  async uploadOriginal(path: string, buffer: Buffer): Promise<void> {
    const { error } = await this.client.storage
      .from(ORIGINALS_BUCKET)
      .upload(path, buffer, { contentType: 'image/webp', upsert: true });
    if (error) {
      throw this.failure('Failed to keep the photo', error.message);
    }
  }

  async downloadOriginal(path: string): Promise<Buffer> {
    return this.download(ORIGINALS_BUCKET, path);
  }

  private async download(bucket: string, path: string): Promise<Buffer> {
    const { data, error } = await this.client.storage
      .from(bucket)
      .download(path);
    if (error) {
      throw this.failure('Failed to load the picture', error.message);
    }
    return Buffer.from(await data.arrayBuffer());
  }

  /**
   * Creates the profile row if it is missing. An existing profile is left
   * alone: overwriting it would reset the user's display name and role.
   */
  async ensureProfile(profileId: string, displayName?: string | null) {
    if (this.knownProfiles.has(profileId)) {
      return;
    }
    const { error } = await this.client.from('profiles').upsert(
      {
        id: profileId,
        role: 'member',
        display_name: displayName ?? null,
      },
      { onConflict: 'id', ignoreDuplicates: true },
    );

    if (error) {
      throw this.failure('Failed to ensure Closette profile', error.message);
    }
    this.knownProfiles.add(profileId);
  }

  /** One garment, only if it belongs to this profile. */
  async findGarment(
    id: string,
    profileId: string,
  ): Promise<Record<string, unknown> | null> {
    const { data, error } = await this.client
      .from('garments')
      .select('*')
      .eq('id', id)
      .eq('profile_id', profileId)
      .is('trashed_at', null)
      .maybeSingle<Record<string, unknown>>();

    if (error) {
      throw this.failure('Failed to look up garment', error.message);
    }
    return data;
  }

  async updateGarment(
    id: string,
    profileId: string,
    fields: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { data, error } = await this.client
      .from('garments')
      .update(fields)
      .eq('id', id)
      .eq('profile_id', profileId)
      .is('trashed_at', null)
      .select()
      .single<Record<string, unknown>>();

    if (error) {
      throw this.failure('Failed to update garment', error.message);
    }
    return data;
  }

  /**
   * Inserts a garment. `row.id` makes this safe to repeat: if the row is
   * already there (an earlier try got through), that row is returned.
   */
  async insertGarment(
    row: Record<string, unknown> & { id: string; profile_id: string },
  ): Promise<Record<string, unknown>> {
    const response = await this.client
      .from('garments')
      .insert(row)
      .select()
      .single();

    if (response.error?.code === UNIQUE_VIOLATION) {
      const existing = await this.findGarment(row.id, row.profile_id);
      if (existing) {
        return existing;
      }
    }
    if (response.error) {
      throw this.failure('Failed to save garment', response.error.message);
    }
    return response.data as Record<string, unknown>;
  }

  async listGarmentsForProfile(
    profileId: string,
  ): Promise<Record<string, unknown>[]> {
    const { data, error } = await this.client
      .from('garments')
      .select('*')
      .eq('profile_id', profileId)
      .is('trashed_at', null)
      .order('created_at', { ascending: false });

    if (error) {
      throw this.failure('Failed to list garments', error.message);
    }
    return (data ?? []) as Record<string, unknown>[];
  }

  async deleteGarment(garmentId: string, profileId: string) {
    const { data: existing, error: loadError } = await this.client
      .from('garments')
      .select('id, cutout_path')
      .eq('id', garmentId)
      .eq('profile_id', profileId)
      .is('trashed_at', null)
      .maybeSingle();

    if (loadError) {
      throw this.failure('Failed to load garment', loadError.message);
    }
    if (!existing) {
      return { deleted: false };
    }

    const cutoutPath =
      typeof existing.cutout_path === 'string' ? existing.cutout_path : null;
    if (cutoutPath) {
      await this.client.storage
        .from(this.getWardrobeImagesBucket())
        .remove([cutoutPath]);
    }
    await this.client.storage
      .from(ORIGINALS_BUCKET)
      .remove([`${profileId}/${garmentId}.webp`]);

    const { error } = await this.client
      .from('garments')
      .delete()
      .eq('id', garmentId)
      .eq('profile_id', profileId)
      .is('trashed_at', null);

    if (error) {
      throw this.failure('Failed to delete garment', error.message);
    }
    return { deleted: true };
  }
}
