-- See it on me: full-body try-on photos, outfit try-on jobs and a per-step cache.
-- Apply after 20261113_brand_collabs.sql and 20261115_profile_and_password.sql.
--
-- Both buckets are PRIVATE. Full-body photos are personal, so the app never
-- reads them directly: Nest (service role) uploads and downloads them and
-- hands the app short-lived signed URLs.

alter table public.users
  add column if not exists tryon_photo_path text;

insert into storage.buckets (id, name, public)
values ('tryon-photos', 'tryon-photos', false)
on conflict (id) do update set public = false;

insert into storage.buckets (id, name, public)
values ('tryon-results', 'tryon-results', false)
on conflict (id) do update set public = false;

create table if not exists public.tryon_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed')),
  -- Ordered as applied: [{ source, id, slot, cloth_type, name, brand_id, brand_name, price, image_url }]
  pieces jsonb not null,
  person_photo_path text not null,
  total_steps smallint not null check (total_steps between 1 and 3),
  completed_steps smallint not null default 0,
  result_path text,
  error text,
  engine text,
  model_version text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz
);

create index if not exists tryon_jobs_user_created_idx
  on public.tryon_jobs (user_id, created_at desc);

create or replace function public.set_tryon_job_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists tryon_jobs_set_updated_at on public.tryon_jobs;
create trigger tryon_jobs_set_updated_at
before update on public.tryon_jobs
for each row
execute function public.set_tryon_job_updated_at();

alter table public.tryon_jobs enable row level security;

-- Users may read their own jobs. Only Nest (service role) creates and updates them.
drop policy if exists tryon_jobs_select_own on public.tryon_jobs;
create policy tryon_jobs_select_own
  on public.tryon_jobs for select
  to authenticated
  using (auth.uid() = user_id);

-- One row per generated step. The key hashes the person photo, every garment
-- applied so far (in order) and the model version, so a step is reused when
-- only a later layer changes.
create table if not exists public.tryon_cache (
  key text primary key,
  user_id uuid not null references public.users (id) on delete cascade,
  result_path text not null,
  created_at timestamptz not null default now()
);

create index if not exists tryon_cache_user_idx on public.tryon_cache (user_id);

-- No policies: service role only.
alter table public.tryon_cache enable row level security;
