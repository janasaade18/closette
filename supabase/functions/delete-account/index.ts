import { json, optionsResponse, requireUser } from '../_shared/requireAdmin.ts';
import { deleteAccount } from './handler.ts';

Deno.serve(async (req) => {
  const options = optionsResponse(req);
  if (options) return options;

  const gate = await requireUser(req);
  if ('error' in gate) return gate.error;
  const { userId, email, service, anon } = gate;

  const body = await req.json().catch(() => null);
  try {
    const result = await deleteAccount(String(body?.password ?? ''), {
      service,
      userId,
      wardrobeBucket: Deno.env.get('SUPABASE_WARDROBE_IMAGES_BUCKET')?.trim() || 'wardrobe-images',
      checkPassword: async (password) => {
        const { data, error } = await anon.auth.signInWithPassword({ email, password });
        return !error && data.user?.id === userId;
      },
    });
    return json(result.body, result.status);
  } catch (error) {
    console.error('delete-account', error);
    return json({ error: 'Could not delete everything. Try again.' }, 502);
  }
});
