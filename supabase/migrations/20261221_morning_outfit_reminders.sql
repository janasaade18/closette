-- Morning outfit reminder preferences on public.users.
-- Keeps the user's daily reminder toggle and HH:MM time across reinstalls and devices.

alter table public.users
  add column if not exists morning_reminder_enabled boolean not null default true,
  add column if not exists morning_reminder_time text not null default '08:00';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'users_morning_reminder_time_format'
      and conrelid = 'public.users'::regclass
  ) then
    alter table public.users
      add constraint users_morning_reminder_time_format
      check (morning_reminder_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
  end if;
end
$$;
