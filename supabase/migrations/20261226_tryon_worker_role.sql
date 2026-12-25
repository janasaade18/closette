-- Record which try-on worker ('main' or 'backup') made each look.
alter table public.tryon_jobs
  add column if not exists worker text
  check (worker is null or worker in ('main', 'backup'));
