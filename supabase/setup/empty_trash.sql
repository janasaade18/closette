-- Runs the empty-trash function every hour. Run this once in the SQL editor,
-- after replacing the URL. It is not a migration, because the values are
-- different for each project and must never be in Git.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Kept encrypted in Supabase Vault.
-- This job reuses the existing 'payouts_cron_secret' (created by hourly_payouts.sql);
-- no new cron secret is created. The empty-trash function uses EMPTY_TRASH_CRON_SECRET
-- when it is set, and otherwise falls back to PAYOUTS_CRON_SECRET. Leave
-- EMPTY_TRASH_CRON_SECRET unset so the function accepts this existing secret.
delete from vault.secrets where name = 'empty_trash_url';
select vault.create_secret('https://YOUR-PROJECT-REF.supabase.co/functions/v1/empty-trash', 'empty_trash_url');

select cron.schedule(
  'closette-hourly-empty-trash',
  '17 * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'empty_trash_url'),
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
-- Scheduled job runs:    select d.* from cron.job_run_details d
--                        join cron.job j on j.jobid = d.jobid
--                        where j.jobname = 'closette-hourly-empty-trash'
--                        order by d.start_time desc limit 20;
-- To stop it:            select cron.unschedule('closette-hourly-empty-trash');
