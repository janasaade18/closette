-- CAL-1: the outfit calendar (planned and worn days) and saved outfits.
-- `pieces` is a snapshot of the app's DailyOutfitPiece[], so past days and
-- saved outfits still show after a garment is deleted from the closet.

-- ------------------------------------------------------------ outfit_days
create table if not exists public.outfit_days (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null,
  status text not null check (status in ('planned', 'worn')),
  pieces jsonb not null
    check (jsonb_typeof(pieces) = 'array' and jsonb_array_length(pieces) between 1 and 12),
  -- True when it was planned first, so undoing "worn" brings the plan back.
  was_planned boolean not null default false,
  occasion text,
  note text check (char_length(note) <= 300),
  recommendation_id text,
  outfit_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- One outfit per day. Also the index the calendar and wear counts read.
  unique (user_id, day)
);

create or replace function public.touch_outfit_days()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists outfit_days_touch on public.outfit_days;
create trigger outfit_days_touch
  before update on public.outfit_days
  for each row execute function public.touch_outfit_days();

alter table public.outfit_days enable row level security;

grant select, insert, update, delete on public.outfit_days to authenticated;

drop policy if exists outfit_days_select_own on public.outfit_days;
create policy outfit_days_select_own
  on public.outfit_days for select
  to authenticated
  using ( (select auth.uid()) = user_id );

drop policy if exists outfit_days_insert_own on public.outfit_days;
create policy outfit_days_insert_own
  on public.outfit_days for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

drop policy if exists outfit_days_update_own on public.outfit_days;
create policy outfit_days_update_own
  on public.outfit_days for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

drop policy if exists outfit_days_delete_own on public.outfit_days;
create policy outfit_days_delete_own
  on public.outfit_days for delete
  to authenticated
  using ( (select auth.uid()) = user_id );

-- ---------------------------------------------------------- saved_outfits
create table if not exists public.saved_outfits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 60),
  pieces jsonb not null
    check (jsonb_typeof(pieces) = 'array' and jsonb_array_length(pieces) between 1 and 12),
  -- The piece ids, sorted and joined: the same outfit can't be saved twice.
  pieces_key text not null check (pieces_key <> ''),
  occasion text,
  source text not null default 'daily' check (source in ('daily', 'muse', 'calendar')),
  recommendation_id text,
  outfit_id text,
  created_at timestamptz not null default now(),
  unique (user_id, pieces_key)
);

create index if not exists saved_outfits_user_created_idx
  on public.saved_outfits (user_id, created_at desc);

alter table public.saved_outfits enable row level security;

grant select, insert, update, delete on public.saved_outfits to authenticated;

drop policy if exists saved_outfits_select_own on public.saved_outfits;
create policy saved_outfits_select_own
  on public.saved_outfits for select
  to authenticated
  using ( (select auth.uid()) = user_id );

drop policy if exists saved_outfits_insert_own on public.saved_outfits;
create policy saved_outfits_insert_own
  on public.saved_outfits for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

drop policy if exists saved_outfits_update_own on public.saved_outfits;
create policy saved_outfits_update_own
  on public.saved_outfits for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

drop policy if exists saved_outfits_delete_own on public.saved_outfits;
create policy saved_outfits_delete_own
  on public.saved_outfits for delete
  to authenticated
  using ( (select auth.uid()) = user_id );
