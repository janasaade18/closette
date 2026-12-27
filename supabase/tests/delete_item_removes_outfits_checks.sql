-- Run after 20261226_delete_item_removes_outfits.sql and 20261227_calendar_events.sql.
-- Creates its own two users. Everything is rolled back.

begin;

do $$
declare
  a constant uuid := '00000000-0000-4000-8000-000000261201';
  b constant uuid := '00000000-0000-4000-8000-000000261202';
  item constant uuid := '00000000-0000-4000-8000-000000261211';
  other1 constant uuid := '00000000-0000-4000-8000-000000261212';
  other2 constant uuid := '00000000-0000-4000-8000-000000261213';
  b_item constant uuid := '00000000-0000-4000-8000-000000261214';
  gone constant uuid := '00000000-0000-4000-8000-000000261215';
  p_item jsonb;
  p_legacy jsonb;
  p_other1 jsonb;
  p_other2 jsonb;
  p_shop jsonb;
  p_gone jsonb;
  p_gone_shop jsonb;
  p_b jsonb;
  usage record;
  actual jsonb;
  before_b jsonb;
  after_b jsonb;
  n int;
begin
  insert into auth.users (id, email) values
    (a, 'delete-item-check-a@example.com'),
    (b, 'delete-item-check-b@example.com');
  insert into public.profiles (id, display_name, role) values
    (a, 'Delete item check A', 'member'),
    (b, 'Delete item check B', 'member')
  on conflict (id) do nothing;

  insert into public.garments (id, profile_id, cutout_path) values
    (item, a, 'delete-item-check/item.png'),
    (other1, a, 'delete-item-check/other1.png'),
    (other2, a, 'delete-item-check/other2.png'),
    (b_item, b, 'delete-item-check/b-item.png');

  p_item := jsonb_build_object('id', item::text, 'source', 'closet', 'slot', 'top');
  p_legacy := jsonb_build_object('id', item::text, 'slot', 'top');
  p_other1 := jsonb_build_object('id', other1::text, 'source', 'closet', 'slot', 'bottom');
  p_other2 := jsonb_build_object('id', other2::text, 'source', 'closet', 'slot', 'shoes');
  p_shop := jsonb_build_object('id', item::text, 'source', 'shop', 'slot', 'top');
  p_gone := jsonb_build_object('id', gone::text, 'slot', 'outer');
  p_gone_shop := jsonb_build_object('id', gone::text, 'source', 'shop', 'slot', 'outer');
  p_b := jsonb_build_object('id', b_item::text, 'source', 'closet', 'slot', 'bottom');

  if public.outfit_piece_is_closet(p_item, item) is distinct from true
     or public.outfit_piece_is_closet(p_legacy, item) is distinct from true
     or public.outfit_piece_is_closet(p_shop, item) is distinct from false
     or public.outfit_piece_is_closet(p_other1, item) is distinct from false then
    raise exception 'outfit_piece_is_closet matched the wrong pieces';
  end if;

  insert into public.saved_outfits (user_id, name, pieces, pieces_key) values
    (a, 'Uses item', jsonb_build_array(p_item, p_other1), 'uses-item'),
    (a, 'Legacy item', jsonb_build_array(p_legacy), 'legacy-item'),
    (a, 'Shop same id', jsonb_build_array(p_shop, p_other1), 'shop-same-id'),
    (a, 'Other items', jsonb_build_array(p_other1, p_other2), 'other-items'),
    (b, 'B uses same id', jsonb_build_array(p_item, p_b), 'uses-item');

  insert into public.outfit_days (user_id, day, status, pieces, was_planned) values
    (a, '2099-01-01', 'planned', jsonb_build_array(p_item, p_other1), true),
    (a, '2099-01-02', 'worn', jsonb_build_array(p_other1, p_item, p_other2), false),
    (a, '2099-01-03', 'worn', jsonb_build_array(p_item), false),
    (a, '2099-01-04', 'worn', jsonb_build_array(p_other1, p_other2), false),
    (a, '2099-01-05', 'planned', jsonb_build_array(p_shop, p_other2), true),
    (b, '2099-01-01', 'planned', jsonb_build_array(p_item, p_b), true),
    (b, '2099-01-02', 'worn', jsonb_build_array(p_item, p_b), false),
    (b, '2099-01-03', 'worn', jsonb_build_array(p_legacy), false);

  insert into public.calendar_events (user_id, day, title) values
    (a, '2099-01-01', 'Wedding'),
    (a, '2099-01-01', 'Dentist');

  select jsonb_build_object(
    'saved', (select jsonb_agg(to_jsonb(s) order by s.id) from public.saved_outfits s where s.user_id = b),
    'days', (select jsonb_agg(to_jsonb(d) order by d.id) from public.outfit_days d where d.user_id = b)
  ) into before_b;

  -- Usage counts, as each user.
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', a::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);

  select * into usage from public.garment_outfit_usage(item);
  if usage.saved_count is distinct from 2
     or usage.planned_count is distinct from 1
     or usage.worn_count is distinct from 2 then
    raise exception 'wrong usage for A: saved %, planned %, worn %',
      usage.saved_count, usage.planned_count, usage.worn_count;
  end if;

  perform set_config('request.jwt.claim.sub', b::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  select * into usage from public.garment_outfit_usage(item);
  if usage.saved_count is distinct from 1
     or usage.planned_count is distinct from 1
     or usage.worn_count is distinct from 2 then
    raise exception 'wrong usage for B: saved %, planned %, worn %',
      usage.saved_count, usage.planned_count, usage.worn_count;
  end if;

  perform set_config('request.jwt.claim.sub', a::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);

  -- A failed delete must leave the outfits as they were.
  begin
    delete from public.garments where id = item;
    raise exception 'simulated failure' using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    null;
  end;
  select * into usage from public.garment_outfit_usage(item);
  if usage.saved_count is distinct from 2
     or usage.planned_count is distinct from 1
     or usage.worn_count is distinct from 2 then
    raise exception 'a failed garment delete changed the outfits';
  end if;

  -- The owner deletes the closet item.
  delete from public.garments where id = item;
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'garment was not deleted'; end if;

  perform set_config('role', 'none', true);
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);

  if exists (select 1 from public.saved_outfits where user_id = a and pieces_key in ('uses-item', 'legacy-item')) then
    raise exception 'saved outfit using the item still exists';
  end if;
  select pieces into actual from public.saved_outfits where user_id = a and pieces_key = 'shop-same-id';
  if actual is distinct from jsonb_build_array(p_shop, p_other1) then
    raise exception 'shop piece with the same id was changed';
  end if;
  if not exists (select 1 from public.saved_outfits where user_id = a and pieces_key = 'other-items') then
    raise exception 'unrelated saved outfit was deleted';
  end if;

  if exists (select 1 from public.outfit_days where user_id = a and day = '2099-01-01') then
    raise exception 'planned day using the item still exists';
  end if;
  select count(*) into n from public.calendar_events where user_id = a and day = '2099-01-01';
  if n <> 2 then raise exception 'calendar events changed (% left)', n; end if;

  select pieces into actual from public.outfit_days where user_id = a and day = '2099-01-02';
  if actual is distinct from jsonb_build_array(p_other1, p_other2) then
    raise exception 'worn day with other pieces is wrong: %', actual;
  end if;
  if exists (select 1 from public.outfit_days where user_id = a and day = '2099-01-03') then
    raise exception 'worn day with only the item still exists';
  end if;
  select pieces into actual from public.outfit_days where user_id = a and day = '2099-01-04';
  if actual is distinct from jsonb_build_array(p_other1, p_other2) then
    raise exception 'unrelated worn day changed: %', actual;
  end if;
  select pieces into actual from public.outfit_days where user_id = a and day = '2099-01-05';
  if actual is distinct from jsonb_build_array(p_shop, p_other2) then
    raise exception 'planned day with the shop piece changed: %', actual;
  end if;

  select jsonb_build_object(
    'saved', (select jsonb_agg(to_jsonb(s) order by s.id) from public.saved_outfits s where s.user_id = b),
    'days', (select jsonb_agg(to_jsonb(d) order by d.id) from public.outfit_days d where d.user_id = b)
  ) into after_b;
  if after_b is distinct from before_b then
    raise exception 'deleting A''s item changed B''s outfits';
  end if;

  -- Rows left over from garments deleted before the migration.
  insert into public.saved_outfits (user_id, name, pieces, pieces_key) values
    (a, 'Old deleted item', jsonb_build_array(p_gone, p_other1), 'old-deleted'),
    (a, 'Shop only old id', jsonb_build_array(p_gone_shop), 'old-shop'),
    (a, 'Belongs to B', jsonb_build_array(p_b), 'belongs-to-b');
  insert into public.outfit_days (user_id, day, status, pieces) values
    (a, '2099-01-06', 'planned', jsonb_build_array(p_gone, p_other1)),
    (a, '2099-01-07', 'worn', jsonb_build_array(p_other1, p_gone, p_gone_shop)),
    (a, '2099-01-08', 'worn', jsonb_build_array(p_gone));

  -- Remove B's synthetic references to A's item so the global cleanup below
  -- leaves B's remaining rows unchanged.
  delete from public.saved_outfits where user_id = b;
  delete from public.outfit_days where user_id = b;
  insert into public.saved_outfits (user_id, name, pieces, pieces_key) values
    (b, 'B outfit', jsonb_build_array(p_b), 'b-outfit');
  insert into public.outfit_days (user_id, day, status, pieces) values
    (b, '2099-01-01', 'planned', jsonb_build_array(p_b));
end;
$$;

-- The same cleanup statement as in the migration.
do $$
declare
  saved_deleted int;
  planned_deleted int;
  worn_deleted int;
  worn_updated int;
begin
  delete from public.saved_outfits s
  where exists (
    select 1
    from jsonb_array_elements(s.pieces) as p(piece)
    where coalesce(p.piece->>'source', 'closet') = 'closet'
      and not exists (
        select 1 from public.garments g
        where g.profile_id = s.user_id
          and g.id::text = p.piece->>'id'
      )
  );
  get diagnostics saved_deleted = row_count;

  delete from public.outfit_days d
  where d.status = 'planned'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where coalesce(p.piece->>'source', 'closet') = 'closet'
        and not exists (
          select 1 from public.garments g
          where g.profile_id = d.user_id
            and g.id::text = p.piece->>'id'
        )
    );
  get diagnostics planned_deleted = row_count;

  delete from public.outfit_days d
  where d.status = 'worn'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where coalesce(p.piece->>'source', 'closet') = 'closet'
        and not exists (
          select 1 from public.garments g
          where g.profile_id = d.user_id
            and g.id::text = p.piece->>'id'
        )
    )
    and not exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where not (
        coalesce(p.piece->>'source', 'closet') = 'closet'
        and not exists (
          select 1 from public.garments g
          where g.profile_id = d.user_id
            and g.id::text = p.piece->>'id'
        )
      )
    );
  get diagnostics worn_deleted = row_count;

  update public.outfit_days d
  set pieces = (
    select jsonb_agg(p.piece order by p.ord)
    from jsonb_array_elements(d.pieces) with ordinality as p(piece, ord)
    where not (
      coalesce(p.piece->>'source', 'closet') = 'closet'
      and not exists (
        select 1 from public.garments g
        where g.profile_id = d.user_id
          and g.id::text = p.piece->>'id'
      )
    )
  )
  where d.status = 'worn'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where coalesce(p.piece->>'source', 'closet') = 'closet'
        and not exists (
          select 1 from public.garments g
          where g.profile_id = d.user_id
            and g.id::text = p.piece->>'id'
        )
    );
  get diagnostics worn_updated = row_count;

  raise notice 'Deleted-item cleanup: % saved outfits deleted, % planned days deleted, % worn days deleted, % worn days updated',
    saved_deleted, planned_deleted, worn_deleted, worn_updated;
end;
$$;

do $$
declare
  a constant uuid := '00000000-0000-4000-8000-000000261201';
  b constant uuid := '00000000-0000-4000-8000-000000261202';
  other1 constant uuid := '00000000-0000-4000-8000-000000261212';
  gone constant uuid := '00000000-0000-4000-8000-000000261215';
  actual jsonb;
  n int;
begin
  if exists (select 1 from public.saved_outfits where user_id = a and pieces_key in ('old-deleted', 'belongs-to-b')) then
    raise exception 'cleanup kept a saved outfit with a missing closet item';
  end if;
  if not exists (select 1 from public.saved_outfits where user_id = a and pieces_key = 'old-shop') then
    raise exception 'cleanup removed a shop piece';
  end if;
  if not exists (select 1 from public.saved_outfits where user_id = a and pieces_key = 'shop-same-id') then
    raise exception 'cleanup removed another shop piece';
  end if;
  if exists (select 1 from public.outfit_days where user_id = a and day in ('2099-01-06', '2099-01-08')) then
    raise exception 'cleanup kept a planned day or an empty worn day';
  end if;
  select pieces into actual from public.outfit_days where user_id = a and day = '2099-01-07';
  if actual is distinct from jsonb_build_array(
       jsonb_build_object('id', other1::text, 'source', 'closet', 'slot', 'bottom'),
       jsonb_build_object('id', gone::text, 'source', 'shop', 'slot', 'outer')
     ) then
    raise exception 'cleanup of worn day is wrong: %', actual;
  end if;
  if not exists (select 1 from public.saved_outfits where user_id = b and pieces_key = 'b-outfit')
     or not exists (select 1 from public.outfit_days where user_id = b and day = '2099-01-01') then
    raise exception 'cleanup changed B''s valid outfits';
  end if;

  -- Account deletion. Removing the profile cascades to the garments, which
  -- fires the trigger even when the account's outfits are already gone.
  delete from auth.users where id = a;
  delete from public.profiles where id = a;

  if exists (select 1 from auth.users where id = a)
     or exists (select 1 from public.garments where profile_id = a)
     or exists (select 1 from public.saved_outfits where user_id = a)
     or exists (select 1 from public.outfit_days where user_id = a) then
    raise exception 'account deletion left A''s data';
  end if;

  select count(*) into n from public.saved_outfits where user_id = b;
  if n <> 1 then raise exception 'deleting A''s account changed B''s saved outfits'; end if;

  -- The other order: garments go first, while the outfits still exist.
  delete from public.profiles where id = b;
  if exists (select 1 from public.saved_outfits where user_id = b)
     or exists (select 1 from public.outfit_days where user_id = b) then
    raise exception 'cascading garment deletion did not clean B''s outfits';
  end if;
  delete from auth.users where id = b;

  raise notice 'Delete item removes outfits: all checks passed.';
end;
$$;

rollback;

select 'delete item removes outfits: all checks passed' as result;
