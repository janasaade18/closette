-- Runs the run-payouts function every hour. Run this once in the SQL editor,
-- after replacing the two values. It is not a migration, because the values are
-- different for each project and must never be in Git.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Kept encrypted in Supabase Vault. The secret is the same one you gave the
-- functions: supabase secrets set PAYOUTS_CRON_SECRET=...
delete from vault.secrets where name in ('payouts_url', 'payouts_cron_secret');
select vault.create_secret('https://YOUR-PROJECT-REF.supabase.co/functions/v1/run-payouts', 'payouts_url');
select vault.create_secret('YOUR-PAYOUTS-CRON-SECRET', 'payouts_cron_secret');

select cron.schedule(
  'closette-hourly-payouts',
  '7 * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'payouts_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'payouts_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);

-- To see the last runs:  select * from net._http_response order by created desc limit 5;
-- To stop it:            select cron.unschedule('closette-hourly-payouts');
