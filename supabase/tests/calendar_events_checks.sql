-- Run after 20261227_calendar_events.sql. Everything is rolled back.
-- Needs two users in auth.users; adds none.

begin;

do $$
declare
  a uuid;
  b uuid;
  event uuid;
  n int;
begin
  select id into a from auth.users order by created_at, id limit 1;
  select id into b from auth.users where id <> a order by created_at, id limit 1;
  if b is null then
    raise exception 'Need at least two users.';
  end if;

  if not (select event_reminders_enabled from public.users where id = a) then
    raise exception 'event reminders should be on by default';
  end if;

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', a::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);

  insert into public.calendar_events (user_id, day, title, important)
  values (a, '2099-01-02', 'Wedding', true) returning id into event;
  insert into public.calendar_events (user_id, day, title) values (a, '2099-01-02', 'Dentist');
  insert into public.outfit_days (user_id, day, status, pieces)
  values (a, '2099-01-02', 'planned', '[{"id":"x"}]');

  delete from public.outfit_days where user_id = a and day = '2099-01-02';
  select count(*) into n from public.calendar_events where user_id = a and day = '2099-01-02';
  if n <> 2 then raise exception 'deleting the outfit changed the events (% left)', n; end if;

  insert into public.outfit_days (user_id, day, status, pieces)
  values (a, '2099-01-02', 'planned', '[{"id":"x"}]');
  delete from public.calendar_events where user_id = a and title = 'Dentist';
  select count(*) into n from public.outfit_days where user_id = a and day = '2099-01-02';
  if n <> 1 then raise exception 'deleting an event deleted the outfit'; end if;

  begin
    insert into public.calendar_events (user_id, day, title) values (a, '2099-01-02', '   ');
    raise exception 'an empty title was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.calendar_events (user_id, day, title) values (a, '2099-01-02', repeat('x', 61));
    raise exception 'a 61 character title was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.calendar_events (user_id, day, title) values (b, '2099-01-02', 'Not mine');
    raise exception 'an event was added for someone else';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.calendar_events set user_id = b where id = event;
    raise exception 'an event was given to someone else';
  exception when insufficient_privilege then null;
  end;

  perform set_config('request.jwt.claim.sub', b::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  select count(*) into n from public.calendar_events where id = event;
  if n <> 0 then raise exception 'another account can read the event'; end if;
  update public.calendar_events set title = 'Hacked' where id = event;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'another account can change the event'; end if;
  delete from public.calendar_events where id = event;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'another account can delete the event'; end if;

  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  begin
    select count(*) into n from public.calendar_events;
    if n <> 0 then raise exception 'signed-out visitors can read events'; end if;
  exception when insufficient_privilege then null;
  end;
end;
$$;

rollback;

select 'calendar events: all checks passed' as result;
