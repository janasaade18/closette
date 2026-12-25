-- See it on me: person photo check override tracking + cancellable try-on jobs.
-- Apply after 20261221_see_it_on_me.sql.

alter table public.users
  add column if not exists tryon_photo_override_issue text;

-- Allow cancelling queued/running jobs when a user deletes a look in progress.
do $$
declare
  constraint_name text;
begin
  select c.conname
    into constraint_name
  from pg_constraint c
  join pg_class t on t.oid = c.conrelid
  join pg_namespace n on n.oid = t.relnamespace
  where n.nspname = 'public'
    and t.relname = 'tryon_jobs'
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%queued%'
    and pg_get_constraintdef(c.oid) like '%running%';

  if constraint_name is not null then
    execute format('alter table public.tryon_jobs drop constraint %I', constraint_name);
  end if;
end $$;

alter table public.tryon_jobs
  add constraint tryon_jobs_status_check
  check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled'));

-- Reinforce private storage buckets (service-role signed URLs only; no public reads).
update storage.buckets
  set public = false
where id in ('tryon-photos', 'tryon-results');
