-- Run after 20261227_closet_trash.sql.
-- Creates its own two users. Everything is rolled back.

begin;

do $$
declare
  a constant uuid := '00000000-0000-4000-8000-000000271201';
  b constant uuid := '00000000-0000-4000-8000-000000271202';
  g1 constant uuid := '00000000-0000-4000-8000-000000271211';
  g2 constant uuid := '00000000-0000-4000-8000-000000271212';
  g3 constant uuid := '00000000-0000-4000-8000-000000271213';
  gb constant uuid := '00000000-0000-4000-8000-000000271214';
  p1 jsonb;
  p2 jsonb;
  p3 jsonb;
  pb jsonb;
  n int;
  t timestamptz;
  h boolean;
  actual jsonb;
begin
  insert into auth.users (id, email) values
    (a, 'closet-trash-check-a@example.com'),
    (b, 'closet-trash-check-b@example.com');
  insert into public.profiles (id, display_name, role) values
    (a, 'Closet trash check A', 'member'),
    (b, 'Closet trash check B', 'member')
  on conflict (id) do nothing;

  insert into public.garments (id, profile_id, cutout_path) values
    (g1, a, 'closet-trash-check/1.png'),
    (g2, a, 'closet-trash-check/2.png'),
    (g3, a, 'closet-trash-check/3.png'),
    (gb, b, 'closet-trash-check/b.png');

  p1 := jsonb_build_object('id', g1::text, 'source', 'closet');
  -- Older pieces may have no source; they count as closet pieces.
  p2 := jsonb_build_object('id', g2::text);
  p3 := jsonb_build_object('id', g3::text, 'source', 'closet');
  pb := jsonb_build_object('id', gb::text, 'source', 'closet');

  insert into public.saved_outfits (user_id, name, pieces, pieces_key) values
    (a, 'One item', jsonb_build_array(p1, p3), 'one'),
    (a, 'Two items', jsonb_build_array(p1, p2), 'two'),
    (a, 'Shop', jsonb_build_array(jsonb_build_object('id', g1::text, 'source', 'shop')), 'shop'),
    (b, 'B outfit', jsonb_build_array(pb, p1), 'b');

  insert into public.outfit_days (user_id, day, status, pieces, was_planned) values
    (a, '2099-01-01', 'planned', jsonb_build_array(p1, p2), true),
    (a, '2099-01-02', 'worn', jsonb_build_array(p1, p2), false),
    (a, '2099-01-03', 'planned', jsonb_build_array(p1), true),
    (b, '2099-01-01', 'planned', jsonb_build_array(pb, p1), true);

  -- Act as user A.
  set local role authenticated;
  perform set_config('request.jwt.claim.sub', a::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);

  -- A client can't backdate trashed_at.
  update public.garments set trashed_at = now() - interval '11 days' where id = g1;
  select trashed_at into t from public.garments where id = g1;
  if t is distinct from now() then
    raise exception 'client backdated trashed_at: %', t;
  end if;

  -- Nor change the time of an item already in Trash.
  update public.garments set trashed_at = now() - interval '20 days' where id = g1;
  select trashed_at into t from public.garments where id = g1;
  if t is distinct from now() then
    raise exception 'client changed an existing trashed_at: %', t;
  end if;

  select hidden into h from public.saved_outfits where user_id = a and pieces_key = 'one';
  if h is distinct from true then raise exception 'saved outfit was not hidden'; end if;
  select hidden into h from public.outfit_days where user_id = a and day = '2099-01-01';
  if h is distinct from true then raise exception 'planned day was not hidden'; end if;
  select hidden, pieces into h, actual from public.outfit_days where user_id = a and day = '2099-01-02';
  if h is distinct from false or actual is distinct from jsonb_build_array(p1, p2) then
    raise exception 'worn day was hidden or changed';
  end if;
  select hidden into h from public.saved_outfits where user_id = a and pieces_key = 'shop';
  if h is distinct from false then raise exception 'shop piece with the same id hid an outfit'; end if;

  -- Trashing must not run CLOSET-3's delete trigger: every outfit still exists.
  select count(*) into n from public.saved_outfits where user_id = a;
  if n <> 3 then raise exception 'trashing removed saved outfits (% left)', n; end if;
  select count(*) into n from public.outfit_days where user_id = a;
  if n <> 3 then raise exception 'trashing removed outfit days (% left)', n; end if;
  select pieces into actual from public.saved_outfits where user_id = a and pieces_key = 'one';
  if actual is distinct from jsonb_build_array(p1, p3) then
    raise exception 'trashing changed the saved outfit pieces';
  end if;

  -- Restore unhides.
  n := public.restore_garments(array[g1]);
  if n <> 1 then raise exception 'restore returned %, expected 1', n; end if;
  if exists (select 1 from public.saved_outfits where user_id = a and hidden)
     or exists (select 1 from public.outfit_days where user_id = a and hidden) then
    raise exception 'restore did not unhide outfits';
  end if;

  -- Two trashed items: hidden until both are restored.
  n := public.trash_garments(array[g1, g2, gb]);
  if n <> 2 then raise exception 'trash returned %, expected 2', n; end if;
  n := public.trash_garments(array[g1, g2]);
  if n <> 0 then raise exception 'trashing again returned %, expected 0', n; end if;

  n := public.restore_garments(array[g1]);
  select hidden into h from public.saved_outfits where user_id = a and pieces_key = 'two';
  if h is distinct from true then raise exception 'outfit with another trashed item became visible'; end if;
  select hidden into h from public.outfit_days where user_id = a and day = '2099-01-01';
  if h is distinct from true then raise exception 'planned day with another trashed item became visible'; end if;

  n := public.restore_garments(array[g2]);
  select hidden into h from public.saved_outfits where user_id = a and pieces_key = 'two';
  if h is distinct from false then raise exception 'outfit stayed hidden after both items were restored'; end if;
  select hidden into h from public.outfit_days where user_id = a and day = '2099-01-01';
  if h is distinct from false then raise exception 'planned day stayed hidden after both items were restored'; end if;

  -- Planning new pieces over a hidden day replaces the old plan.
  n := public.trash_garments(array[g1]);
  insert into public.outfit_days (user_id, day, status, pieces, was_planned)
  values (a, '2099-01-03', 'planned', jsonb_build_array(p3), true)
  on conflict (user_id, day) do update
    set status = excluded.status,
        pieces = excluded.pieces,
        was_planned = excluded.was_planned;

  select hidden, pieces into h, actual from public.outfit_days where user_id = a and day = '2099-01-03';
  if h is distinct from false or actual is distinct from jsonb_build_array(p3) then
    raise exception 'new plan did not replace the hidden day';
  end if;

  -- New rows and status changes compute hidden too.
  insert into public.saved_outfits (user_id, name, pieces, pieces_key)
  values (a, 'Saved while trashed', jsonb_build_array(p1), 'new-hidden');
  select hidden into h from public.saved_outfits where user_id = a and pieces_key = 'new-hidden';
  if h is distinct from true then raise exception 'new saved outfit with a trashed item was not hidden'; end if;

  update public.outfit_days set status = 'planned' where user_id = a and day = '2099-01-02';
  select hidden into h from public.outfit_days where user_id = a and day = '2099-01-02';
  if h is distinct from true then raise exception 'day changed to planned was not hidden'; end if;
  update public.outfit_days set status = 'worn' where user_id = a and day = '2099-01-02';
  select hidden into h from public.outfit_days where user_id = a and day = '2099-01-02';
  if h is distinct from false then raise exception 'day changed to worn stayed hidden'; end if;

  n := public.restore_garments(array[g1]);
  select hidden, pieces into h, actual from public.outfit_days where user_id = a and day = '2099-01-03';
  if h is distinct from false or actual is distinct from jsonb_build_array(p3) then
    raise exception 'restoring brought back the replaced plan';
  end if;

  -- A can't restore B's items either.
  reset role;

  update public.garments set trashed_at = now() - interval '11 days' where id = gb;
  select trashed_at into t from public.garments where id = gb;
  if t is distinct from now() - interval '11 days' then
    raise exception 'trusted role could not set an earlier trashed_at: %', t;
  end if;

  set local role authenticated;
  perform set_config('request.jwt.claim.sub', a::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  n := public.restore_garments(array[gb]);
  if n <> 0 then raise exception 'A restored B''s item'; end if;
  n := public.trash_garments(array[g1, g2, g3, gb]);
  if n <> 3 then raise exception 'A trashed % items, expected 3', n; end if;

  reset role;

  select trashed_at into t from public.garments where id = gb;
  if t is distinct from now() - interval '11 days' then
    raise exception 'B''s garment changed';
  end if;
  select hidden, pieces into h, actual from public.saved_outfits where user_id = b and pieces_key = 'b';
  if h is distinct from true or actual is distinct from jsonb_build_array(pb, p1) then
    raise exception 'B''s saved outfit is wrong';
  end if;

  -- B restores its own item; A's trashed items don't affect B.
  set local role authenticated;
  perform set_config('request.jwt.claim.sub', b::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  n := public.restore_garments(array[gb]);
  if n <> 1 then raise exception 'B could not restore its item'; end if;
  reset role;

  if exists (select 1 from public.saved_outfits where user_id = b and hidden)
     or exists (select 1 from public.outfit_days where user_id = b and hidden) then
    raise exception 'A''s trashed items hid B''s outfits';
  end if;
  select count(*) into n from public.garments where profile_id = a and trashed_at is not null;
  if n <> 3 then raise exception 'B changed A''s garments'; end if;

  -- Permanent deletion still runs CLOSET-3's trigger.
  delete from public.garments where id = g1;
  if exists (select 1 from public.saved_outfits where user_id = a and pieces_key in ('one', 'two', 'new-hidden')) then
    raise exception 'permanent delete did not remove saved outfits';
  end if;
  select hidden, pieces into h, actual from public.outfit_days where user_id = a and day = '2099-01-02';
  if h is distinct from false or actual is distinct from jsonb_build_array(p2) then
    raise exception 'permanent delete did not update the worn day';
  end if;

  raise notice 'Closet trash: all checks passed.';
end;
$$;

rollback;

select 'closet trash: all checks passed' as result;
