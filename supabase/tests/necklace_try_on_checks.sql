-- Run after 20261217_necklace_try_on.sql and npm run seed:necklaces.
-- The script inserts one temporary row, checks it, then rolls the insert back.
-- Seeded necklaces stay, because they were committed before this transaction.

begin;

do $$
declare
  missing integer;
  policies integer;
begin
  select 6 - count(*) into missing
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'brand_products'
    and column_name in (
      'jewelry_kind',
      'necklace_length_mm',
      'necklace_width_mm',
      'pendant_diameter_mm',
      'try_on_asset_url',
      'try_on_enabled'
    );
  if missing <> 0 then
    raise exception 'necklace try-on columns are missing';
  end if;

  select count(*) into policies
  from pg_policies
  where schemaname = 'public'
    and tablename = 'brand_products'
    and policyname in (
      'brand_products_admin_all',
      'brand_products_owner_all',
      'brand_products_public_select'
    );
  if policies <> 3 then
    raise exception 'brand product RLS policies changed or are missing';
  end if;

  if exists (
    select 1
    from public.brand_products
    where coalesce(description, '') not like '[necklace-seed]%'
      and (
        try_on_enabled is distinct from false
        or jewelry_kind is not null
        or necklace_length_mm is not null
        or necklace_width_mm is not null
        or pendant_diameter_mm is not null
        or try_on_asset_url is not null
      )
  ) then
    raise exception 'existing non-necklace products were changed';
  end if;
end $$;

do $$
declare
  brand uuid;
  probe uuid := 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
begin
  select id into brand from public.brands where name = 'Zara' limit 1;
  if brand is null then
    raise exception 'Brand "Zara" was not found. Run the marketplace seed first.';
  end if;

  begin
    insert into public.brand_products (
      brand_id, name, category, subcategory, jewelry_kind, necklace_length_mm
    ) values (
      brand, 'bad length', 'Jewelry', 'necklace', 'necklace', -1
    );
    raise exception 'negative length was accepted';
  exception
    when check_violation then
      null;
  end;

  insert into public.brand_products (
    brand_id, name, category, subcategory, jewelry_kind, try_on_enabled
  ) values (
    brand, 'enabled without asset', 'Jewelry', 'necklace', 'necklace', true
  );
  if not exists (
    select 1
    from public.brand_products
    where name = 'enabled without asset'
      and category = 'Jewelry'
      and subcategory = 'necklace'
      and jewelry_kind = 'necklace'
      and try_on_enabled = true
      and try_on_asset_url is null
  ) then
    raise exception 'try_on_enabled without an asset URL was rejected';
  end if;

  begin
    insert into public.brand_products (
      brand_id, name, category, subcategory, jewelry_kind, try_on_asset_url, try_on_enabled
    ) values (
      brand, 'accessories necklace', 'Accessories', 'necklace', 'necklace', 'https://example.com/a.png', true
    );
    raise exception 'necklace in Accessories was accepted';
  exception
    when check_violation then
      null;
  end;

  begin
    insert into public.brand_products (
      brand_id, name, category, subcategory, jewelry_kind, try_on_asset_url, try_on_enabled
    ) values (
      brand, 'jpg asset', 'Jewelry', 'necklace', 'necklace', 'https://example.com/a.jpg', true
    );
    raise exception '.jpg asset URL was accepted';
  exception
    when check_violation then
      null;
  end;

  insert into public.brand_products (
    id, brand_id, name, description, category, subcategory, jewelry_kind,
    necklace_length_mm, necklace_width_mm, pendant_diameter_mm,
    try_on_asset_url, try_on_enabled, is_active
  ) values (
    probe, brand, 'SQL Check Necklace', '[necklace-check] temporary',
    'Jewelry', 'necklace', 'necklace',
    450, 1.5, 8,
    'https://example.com/overlay.png', true, true
  );

  update public.brand_products
  set necklace_length_mm = 500,
      try_on_enabled = false
  where id = probe;

  if not exists (
    select 1
    from public.brand_products
    where id = probe
      and necklace_length_mm = 500
      and necklace_width_mm = 1.5
      and pendant_diameter_mm = 8
      and try_on_enabled = false
      and try_on_asset_url = 'https://example.com/overlay.png'
      and jewelry_kind = 'necklace'
  ) then
    raise exception 'update did not store the new length or the disabled flag';
  end if;

  update public.brand_products
  set try_on_enabled = true
  where id = probe;

  if not exists (
    select 1
    from public.brand_products
    where id = probe
      and try_on_enabled = true
      and necklace_length_mm = 500
  ) then
    raise exception 'try_on_enabled could not be turned back on';
  end if;
end $$;

do $$
begin
  if (
    select count(*)
    from public.brand_products
    where id in (
      'd1000000-0000-4000-8000-000000000001',
      'd1000000-0000-4000-8000-000000000002',
      'd1000000-0000-4000-8000-000000000003',
      'd1000000-0000-4000-8000-000000000004',
      'd1000000-0000-4000-8000-000000000005'
    )
  ) <> 5 then
    raise exception 'expected 5 necklace seed products';
  end if;

  if (
    select count(*)
    from public.brand_products
    where id in (
      'd1000000-0000-4000-8000-000000000001',
      'd1000000-0000-4000-8000-000000000002',
      'd1000000-0000-4000-8000-000000000003',
      'd1000000-0000-4000-8000-000000000004',
      'd1000000-0000-4000-8000-000000000005'
    )
      and category = 'Jewelry'
      and subcategory = 'necklace'
      and measure_status = 'manual'
      and measure_confidence is null
      and measure_model_version is null
  ) <> 5 then
    raise exception 'seed products must be Jewelry with measure_status manual';
  end if;

  if not exists (
    select 1 from public.brand_products
    where id = 'd1000000-0000-4000-8000-000000000001'
      and name = 'Diamond Necklace'
      and category = 'Jewelry'
      and measure_status = 'manual'
      and subcategory = 'necklace'
      and jewelry_kind = 'necklace'
      and necklace_length_mm = 450
      and necklace_width_mm = 1.5
      and pendant_diameter_mm = 8
      and try_on_enabled = true
      and is_active = true
      and image_url is not null
      and try_on_asset_url is not null
  ) then
    raise exception 'Diamond Necklace seed row is wrong';
  end if;

  if not exists (
    select 1 from public.brand_products
    where id = 'd1000000-0000-4000-8000-000000000002'
      and name = 'Classic Gold Chain'
      and necklace_length_mm = 500
      and necklace_width_mm = 3
      and pendant_diameter_mm is null
      and try_on_enabled = true
  ) then
    raise exception 'Classic Gold Chain seed row is wrong';
  end if;

  if not exists (
    select 1 from public.brand_products
    where id = 'd1000000-0000-4000-8000-000000000003'
      and name = 'Pearl Pendant Necklace'
      and necklace_length_mm = 420
      and necklace_width_mm = 1.2
      and pendant_diameter_mm = 12
      and try_on_enabled = true
  ) then
    raise exception 'Pearl Pendant Necklace seed row is wrong';
  end if;

  if not exists (
    select 1 from public.brand_products
    where id = 'd1000000-0000-4000-8000-000000000004'
      and name = 'Long Coin Pendant'
      and necklace_length_mm = 700
      and necklace_width_mm = 2
      and pendant_diameter_mm = 20
      and try_on_enabled = true
  ) then
    raise exception 'Long Coin Pendant seed row is wrong';
  end if;

  if not exists (
    select 1 from public.brand_products
    where id = 'd1000000-0000-4000-8000-000000000005'
      and name = 'Silver Choker'
      and necklace_length_mm = 350
      and necklace_width_mm = 4
      and pendant_diameter_mm is null
      and try_on_enabled = false
      and try_on_asset_url is not null
  ) then
    raise exception 'Silver Choker seed row is wrong';
  end if;
end $$;

rollback;
