-- Run after 20261224_product_photo_check.sql. Creates its own people and brand,
-- checks who can approve a photo and who sees it, then rolls everything back.

begin;

create schema photo_check;

create function photo_check.act_as(person uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', person::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', person, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end $$;

create function photo_check.act_as_api() returns void language plpgsql as $$
begin
  perform set_config('role', 'none', true);
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
end $$;

create function photo_check.must_fail(label text, command text) returns void language plpgsql as $$
begin
  begin
    execute command;
  exception when others then
    return;
  end;
  raise exception 'ALLOWED BUT SHOULD NOT BE: %', label;
end $$;

grant usage on schema photo_check to authenticated;

do $$
declare
  shopper constant uuid := '00000000-0000-4000-8000-000000000011';
  seller  constant uuid := '00000000-0000-4000-8000-000000000012';
  boss    constant uuid := '00000000-0000-4000-8000-000000000013';
  shop uuid; item uuid; r public.brand_products; n integer;
begin
  insert into auth.users (id, email)
  select x, 'photo-check-' || right(x::text, 2) || '@example.com' from unnest(array[shopper, seller, boss]) x;
  insert into public.users (id, email)
  select x, 'photo-check-' || right(x::text, 2) || '@example.com' from unnest(array[shopper, seller, boss]) x
  on conflict (id) do nothing;
  update public.users set role = 'admin' where id = boss;
  insert into public.brands (name, owner_user_id) values ('Photo check', seller) returning id into shop;

  -- A brand can't approve its own product, not even while creating it.
  perform photo_check.act_as(seller);
  insert into public.brand_products (brand_id, name, price, category, image_path, photo_status)
  values (shop, 'Check shirt', 50, 'Tops', 'a.jpg', 'approved') returning id into item;
  select * into r from public.brand_products where id = item;
  if r.photo_status <> 'pending' then raise exception 'new product is %', r.photo_status; end if;
  perform photo_check.must_fail('brand approves', format($q$update public.brand_products set photo_status = 'approved' where id = %L$q$, item));
  perform photo_check.must_fail('brand clears the reasons', format($q$update public.brand_products set photo_reasons = '[1]' where id = %L$q$, item));

  perform photo_check.act_as(shopper);
  select count(*) into n from public.brand_products where id = item;
  if n <> 0 then raise exception 'shoppers see an unchecked product'; end if;

  -- The API approves it and stores its own copy of the photo.
  perform photo_check.act_as_api();
  update public.brand_products
  set photo_status = 'approved', photo_checked_at = now(), image_path = 'checked/a.webp',
      primary_color = 'lime', details_detected = true
  where id = item;
  perform photo_check.act_as(shopper);
  select count(*) into n from public.brand_products where id = item;
  if n <> 1 then raise exception 'shoppers do not see an approved product'; end if;

  -- Editing the text keeps the answer. A new photo, link or category doesn't.
  perform photo_check.act_as(seller);
  update public.brand_products set name = 'Better name', price = 45 where id = item returning * into r;
  if r.photo_status <> 'approved' or not r.details_detected then raise exception 'a new name restarted the check'; end if;
  update public.brand_products set primary_color = 'green' where id = item returning * into r;
  if r.details_detected then raise exception 'a typed color still counts as detected'; end if;
  update public.brand_products set image_path = 'outfit.jpg' where id = item returning * into r;
  if r.photo_status <> 'pending' then raise exception 'a new photo kept the old answer'; end if;

  perform photo_check.act_as_api();
  update public.brand_products set photo_status = 'rejected', photo_checked_at = now(),
    photo_reasons = '[{"code":"full_outfit","message":"This shows a full outfit."}]' where id = item;
  perform photo_check.act_as(shopper);
  select count(*) into n from public.brand_products where id = item;
  if n <> 0 then raise exception 'shoppers see a rejected product'; end if;
  perform photo_check.must_fail('ordering a rejected product', format(
    $q$insert into public.product_orders (product_id, unit_price, total_amount, customer_name, customer_phone, customer_location)
       values (%L, 0, 0, 'Sam', '70123456', 'Beirut')$q$, item));

  -- An admin can overrule the check, and it is written down.
  perform photo_check.act_as(boss);
  update public.brand_products set photo_status = 'approved' where id = item returning * into r;
  if r.photo_decided_by <> boss or r.photo_reasons <> '[]'::jsonb then raise exception 'admin approval is wrong: %', r; end if;
  perform photo_check.must_fail('rejecting without a reason', format($q$update public.brand_products set photo_status = 'rejected' where id = %L$q$, item));
  update public.brand_products set photo_status = 'rejected', photo_reasons = '[{"code":"other","message":"Blurry"}]' where id = item;
  select count(*) into n from public.admin_audit_log where target_id = item and action like 'product_photo_%';
  if n <> 2 then raise exception 'expected 2 log rows, found %', n; end if;
  update public.brand_products set photo_check_requested = true where id = item;
  perform photo_check.act_as(seller);
  update public.brand_products set category = 'Bottoms' where id = item returning * into r;
  if r.photo_status <> 'pending' or r.photo_decided_by is not null then raise exception 'a new category kept the old answer'; end if;

  raise notice 'All product photo checks passed.';
end $$;

rollback;
