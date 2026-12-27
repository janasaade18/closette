import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

const PAGE = 100;

export type DeleteAccountDeps = {
  service: SupabaseClient;
  userId: string;
  wardrobeBucket: string;
  checkPassword: (password: string) => Promise<boolean>;
};

export type DeleteAccountResult = { status: number; body: Record<string, unknown> };

/** Removes everything in the user's own folder of a bucket. */
async function emptyFolder(service: SupabaseClient, bucket: string, userId: string) {
  const files = service.storage.from(bucket);
  for (;;) {
    const { data, error } = await files.list(userId, { limit: PAGE });
    // A bucket whose migration hasn't run yet holds nothing.
    if (error && /bucket not found/i.test(error.message)) return;
    if (error) throw error;
    if (!data?.length) return;
    const { error: removeError } = await files.remove(data.map((file) => `${userId}/${file.name}`));
    if (removeError) throw removeError;
    if (data.length < PAGE) return;
  }
}

/**
 * Deletes the signed-in shopper's account, after checking their password.
 * Photos go first and the login last, so if something fails halfway they can
 * sign in and try again. Orders stay for the brand and its payments, without a
 * link to the account.
 */
export async function deleteAccount(password: string, deps: DeleteAccountDeps): Promise<DeleteAccountResult> {
  const { service, userId } = deps;
  if (!password) return { status: 400, body: { error: 'Enter your password.' } };

  const { data: person, error: personError } = await service
    .from('users')
    .select('role')
    .eq('id', userId)
    .maybeSingle();
  if (personError) throw personError;
  const { data: brand, error: brandError } = await service
    .from('brands')
    .select('id')
    .eq('owner_user_id', userId)
    .maybeSingle();
  if (brandError) throw brandError;
  if (person?.role === 'admin' || brand) {
    return { status: 403, body: { error: 'Ask the Closette team to remove a brand or admin account.' } };
  }

  if (!(await deps.checkPassword(password))) {
    return { status: 401, body: { error: 'That password is wrong.' } };
  }

  for (const bucket of [deps.wardrobeBucket, 'garment-originals', 'tryon-photos', 'tryon-results', 'avatars']) {
    await emptyFolder(service, bucket, userId);
  }
  // The closet hangs on profiles, the looks on users, and the calendar, saved
  // outfits, places and chats on the login itself.
  for (const table of ['profiles', 'users']) {
    const { error } = await service.from(table).delete().eq('id', userId);
    if (error) throw error;
  }
  const { error } = await service.auth.admin.deleteUser(userId);
  if (error) throw error;
  return { status: 200, body: { deleted: true } };
}
