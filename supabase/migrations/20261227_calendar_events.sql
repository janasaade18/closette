-- CAL-2: events in the calendar, and the switch for their reminders.
-- Apply after 20261222_calendar_and_saved_outfits.sql. Safe to run again.
-- Events and outfits are separate rows, so deleting one never deletes the other.

create table if not exists public.calendar_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null,
  title text not null check (char_length(title) <= 60 and btrim(title) <> ''),
  -- The phone reminds about these the evening before.
  important boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists calendar_events_user_day_idx
  on public.calendar_events (user_id, day);

create or replace function public.touch_calendar_events()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists calendar_events_touch on public.calendar_events;
create trigger calendar_events_touch
  before update on public.calendar_events
  for each row execute function public.touch_calendar_events();

alter table public.calendar_events enable row level security;

grant select, insert, update, delete on public.calendar_events to authenticated;

drop policy if exists calendar_events_select_own on public.calendar_events;
create policy calendar_events_select_own
  on public.calendar_events for select
  to authenticated
  using ( (select auth.uid()) = user_id );

drop policy if exists calendar_events_insert_own on public.calendar_events;
create policy calendar_events_insert_own
  on public.calendar_events for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

drop policy if exists calendar_events_update_own on public.calendar_events;
create policy calendar_events_update_own
  on public.calendar_events for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

drop policy if exists calendar_events_delete_own on public.calendar_events;
create policy calendar_events_delete_own
  on public.calendar_events for delete
  to authenticated
  using ( (select auth.uid()) = user_id );

alter table public.users
  add column if not exists event_reminders_enabled boolean not null default true;
