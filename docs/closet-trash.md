# Closet Trash

Apply `supabase/migrations/20261227_closet_trash.sql` after `20261226_delete_item_removes_outfits.sql`.

## Rules

- `trash_garments(p_ids uuid[])` moves the caller's active closet items to Trash by setting `garments.trashed_at`. `restore_garments(p_ids uuid[])` sets it back to null. Both return the number of changed items.
- The database sets the time when an app user trashes an item. Trusted roles such as `postgres` and `service_role` can set a different time, for example to test expiration.
- While an item is in Trash, saved outfits and planned days containing it have `hidden = true`. They become visible again when every trashed closet item in them is restored. Worn days are never hidden. Shop pieces don't hide outfits.
- Planning a new outfit on a hidden day replaces the old plan with the usual upsert on `(user_id, day)`. Restoring the old item doesn't bring the old plan back.
- Trashing doesn't remove items from outfits. Only permanent deletion runs the CLOSET-3 delete trigger.
- Nest leaves trashed items out of closet lists, garment lookups and updates, and new try-ons.

## empty-trash function

`supabase/functions/empty-trash` permanently deletes garments and then removes their files from `wardrobe-images`. Each delete checks again that the item is still in Trash, so an item restored at the last moment is kept.

- **Cron mode:** the request has an `x-cron-secret` header matching `EMPTY_TRASH_CRON_SECRET`, or `PAYOUTS_CRON_SECRET` if the former is unset or empty (at least 16 characters). It deletes every item trashed more than 10 days ago.
- **User mode:** the request has `Authorization: Bearer <user access token>` and a body of `{ "ids": ["..."] }` or `{ "all": true }`. It deletes only the caller's items that are in Trash. Other requested ids are returned in `refused`.

The response is `{ "deleted": n, "refused": [...], "errors": [...] }`. An error on one item doesn't stop the others.

## Deploy and schedule

The hourly job reuses the existing `payouts_cron_secret` in Vault, created by `supabase/setup/hourly_payouts.sql`. Make sure `PAYOUTS_CRON_SECRET` is set for the functions and leave `EMPTY_TRASH_CRON_SECRET` unset:

```sh
supabase functions deploy empty-trash --no-verify-jwt
```

Then open `supabase/setup/empty_trash.sql`, replace the URL placeholder with the real value, and run it in the Supabase SQL editor. It schedules `closette-hourly-empty-trash` at minute 17 of every hour.

To see recent runs:

```sql
select * from net._http_response order by created desc limit 5;
```

To stop the job:

```sql
select cron.unschedule('closette-hourly-empty-trash');
```

## Tests

- SQL: `supabase/tests/closet_trash_checks.sql` (rolls back).
- Edge Function: `deno test supabase/functions/empty-trash/index.test.ts`.
- Nest: `npx jest src/supabase/closet-trash.spec.ts`.

## Note

`wardrobe-images` is a public bucket. Changing that is out of scope for this feature.
