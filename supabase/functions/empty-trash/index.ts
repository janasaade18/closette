// Deploy with --no-verify-jwt: the hourly job has no login, it sends EMPTY_TRASH_CRON_SECRET
// or, when that is unset, PAYOUTS_CRON_SECRET.
// Users send their own access token. Both are checked inside the function.
import { createClient } from 'npm:@supabase/supabase-js@2';

import { handleEmptyTrash } from './handler.ts';

/** Every hour: permanently deletes closet items that have been in Trash for 10 days.
 * A user can also permanently delete some or all of their own trashed items. */
Deno.serve((req) => {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  return handleEmptyTrash(req, {
    // Falls back to PAYOUTS_CRON_SECRET when EMPTY_TRASH_CRON_SECRET is unset or empty,
    // so the hourly job can reuse the existing payouts_cron_secret in Vault.
    cronSecret: Deno.env.get('EMPTY_TRASH_CRON_SECRET') || Deno.env.get('PAYOUTS_CRON_SECRET') || '',
    bucket: Deno.env.get('SUPABASE_WARDROBE_IMAGES_BUCKET')?.trim() || 'wardrobe-images',
    service: () => createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''),
    getUser: async (token) => {
      const client = createClient(url, Deno.env.get('SUPABASE_ANON_KEY') ?? '');
      const { data, error } = await client.auth.getUser(token);
      if (error || !data.user) return null;
      return { id: data.user.id };
    },
  });
});
