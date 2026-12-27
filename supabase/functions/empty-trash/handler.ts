import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { json, optionsResponse } from '../_shared/requireAdmin.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 500;
/** The photos "Fix cutout" works on, at <user id>/<piece id>.webp. */
const ORIGINALS_BUCKET = 'garment-originals';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Garment = Record<string, unknown> & { id: string; profile_id: string; trashed_at: string | null };
type ItemError = { id?: string; message: string };

export type TrashDeps = {
  cronSecret: string;
  service: () => SupabaseClient;
  getUser: (token: string) => Promise<{ id: string } | null>;
  bucket?: string;
  now?: () => number;
};

/** Compares without stopping at the first difference. */
export function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i += 1) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return different === 0;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/** cutout_path, plus any other storage path column the garment row has. */
function storagePaths(row: Garment): string[] {
  const paths = new Set<string>();
  for (const [key, value] of Object.entries(row)) {
    if ((key === 'cutout_path' || key.endsWith('_path')) && typeof value === 'string' && value) {
      paths.add(value);
    }
  }
  return [...paths];
}

export async function handleEmptyTrash(req: Request, deps: TrashDeps): Promise<Response> {
  const options = optionsResponse(req);
  if (options) return options;

  const secret = deps.cronSecret;
  const cronHeader = req.headers.get('x-cron-secret');
  const hourly = secret.length >= 16 && sameText(cronHeader ?? '', secret);
  let caller: string | null = null;

  if (!hourly) {
    if (cronHeader !== null) return json({ error: 'Wrong cron secret.' }, 401);
    const header = req.headers.get('Authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return json({ error: 'Sign in first.' }, 401);
    try {
      const user = await deps.getUser(token);
      if (!user) return json({ error: 'Sign in first.' }, 401);
      caller = user.id;
    } catch {
      return json({ error: 'Sign in first.' }, 401);
    }
  }

  let requested: string[] | null = null;
  let all = hourly;
  if (!hourly) {
    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ error: 'Send ids or all: true.' }, 400);
    }
    const input = body as { ids?: unknown; all?: unknown };
    if (input.all !== undefined && typeof input.all !== 'boolean') {
      return json({ error: 'all must be true or false.' }, 400);
    }
    if (input.ids !== undefined && (!Array.isArray(input.ids) || input.ids.some((id) => typeof id !== 'string'))) {
      return json({ error: 'ids must be a list of item ids.' }, 400);
    }
    if (input.all === true) {
      if (input.ids !== undefined) return json({ error: 'Send either ids or all: true.' }, 400);
      all = true;
    } else if (Array.isArray(input.ids)) {
      requested = [...new Set(input.ids as string[])];
    } else {
      return json({ error: 'Send ids or all: true.' }, 400);
    }
  }

  const now = deps.now ?? Date.now;
  const cutoff = new Date(now() - 10 * DAY_MS).toISOString();
  const bucket = deps.bucket || 'wardrobe-images';
  let deleted = 0;
  const refused: string[] = [];
  const errors: ItemError[] = [];

  try {
    const db = deps.service();
    const targets: string[] = [];

    if (all) {
      // Keyset pagination: stable even if rows change while reading.
      let last: string | null = null;
      for (;;) {
        let query = db.from('garments').select('id').not('trashed_at', 'is', null);
        if (hourly) query = query.lt('trashed_at', cutoff);
        else query = query.eq('profile_id', caller as string);
        if (last) query = query.gt('id', last);
        const { data, error } = await query.order('id', { ascending: true }).limit(PAGE_SIZE);
        if (error) throw error;
        const rows = (data ?? []) as { id: string }[];
        for (const row of rows) targets.push(row.id);
        if (rows.length < PAGE_SIZE) break;
        last = rows[rows.length - 1].id;
      }
    } else {
      for (const id of requested ?? []) {
        if (!UUID.test(id)) {
          refused.push(id);
          continue;
        }
        try {
          const { data, error } = await db
            .from('garments')
            .select('id, profile_id, trashed_at')
            .eq('id', id)
            .eq('profile_id', caller as string)
            .not('trashed_at', 'is', null)
            .maybeSingle();
          if (error) throw error;
          if (!data) refused.push(id);
          else targets.push(id);
        } catch (error) {
          errors.push({ id, message: messageOf(error) });
        }
      }
    }

    for (const id of targets) {
      try {
        // The conditions are checked again by the delete itself, so an item
        // restored at the last second stays, together with its files.
        let query = db.from('garments').delete().eq('id', id).not('trashed_at', 'is', null);
        if (hourly) query = query.lt('trashed_at', cutoff);
        else query = query.eq('profile_id', caller as string);
        const { data, error } = await query.select('*');
        if (error) throw error;
        const rows = (data ?? []) as Garment[];
        if (rows.length === 0) {
          if (!hourly) refused.push(id);
          continue;
        }
        deleted += 1;

        const paths = storagePaths(rows[0]);
        if (paths.length) {
          const { error: storageError } = await db.storage.from(bucket).remove(paths);
          if (storageError) {
            errors.push({ id, message: `Item deleted, but its image could not be removed: ${storageError.message}` });
          }
        }
        // Pieces without an original are fine: removing a missing file is no error.
        const { error: originalError } = await db.storage
          .from(ORIGINALS_BUCKET)
          .remove([`${rows[0].profile_id}/${id}.webp`]);
        // Before the fix-cutout migration there is no such bucket.
        if (originalError && !/bucket not found/i.test(originalError.message)) {
          errors.push({ id, message: `Item deleted, but its photo could not be removed: ${originalError.message}` });
        }
      } catch (error) {
        errors.push({ id, message: messageOf(error) });
      }
    }

    return json({ deleted, refused, errors });
  } catch (error) {
    console.error('empty-trash', error);
    errors.push({ message: 'Could not read the Trash. Try again.' });
    return json({ deleted, refused, errors }, 502);
  }
}
