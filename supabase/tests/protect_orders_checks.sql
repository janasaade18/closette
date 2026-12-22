-- Run after 20261223_protect_orders.sql. Creates its own people, brand and
-- products, checks who can do what to an order, then rolls everything back.

begin;

create schema order_check;

create function order_check.act_as(person uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', person::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', person, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end $$;

create function order_check.as_owner() returns void language plpgsql as $$
begin
  perform set_config('role', 'none', true);
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', '', true);
  perform set_config('request.jwt.claims', '', true);
end $$;

create function order_check.must_fail(label text, command text) returns void language plpgsql as $$
begin
  begin
    execute command;
  exception when others then
    return;
  end;
  raise exception 'ALLOWED BUT SHOULD NOT BE: %', label;
end $$;

grant usage on schema order_check to authenticated;

do $$
declare
  shopper constant uuid := '00000000-0000-4000-8000-000000000001';
  other   constant uuid := '00000000-0000-4000-8000-000000000002';
  seller  constant uuid := '00000000-0000-4000-8000-000000000003';
  boss    constant uuid := '00000000-0000-4000-8000-000000000004';
  rival   constant uuid := '00000000-0000-4000-8000-000000000005';
  shop uuid; item uuid; o uuid; o2 uuid; o3 uuid; r record; n integer;
begin
  insert into auth.users (id, email)
  select x, 'order-check-' || right(x::text, 1) || '@example.com'
  from unnest(array[shopper, other, seller, boss, rival]) x;
  insert into public.users (id, email)
  select x, 'order-check-' || right(x::text, 1) || '@example.com'
  from unnest(array[shopper, other, seller, boss, rival]) x
  on conflict (id) do nothing;
  update public.users set role = 'admin' where id = boss;
  insert into public.brands (name, owner_user_id) values ('Order check', seller) returning id into shop;
  insert into public.brands (name, owner_user_id) values ('Order check rival', rival);
  insert into public.brand_products (brand_id, name, price) values (shop, 'Check shirt', 50) returning id into item;

  -- With 20261224_product_photo_check.sql, only approved products can be ordered.
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'brand_products' and column_name = 'photo_status'
  ) then
    execute format('update public.brand_products set photo_status = ''approved'' where id = %L', item);
  end if;

  -- The shopper orders exactly as the app does.
  perform order_check.act_as(shopper);
  insert into public.product_orders
    (product_id, quantity, unit_price, total_amount, customer_name, customer_phone, customer_location, customer_email, notes)
  values (item, 2, 0, 0, 'Sam', '70123456', 'Beirut', 'sam@example.com', null)
  returning id into o;
  select * into r from public.product_orders where id = o;
  if r.total_amount <> 100 or r.unit_price <> 50 or r.status <> 'pending' or r.user_id <> shopper
     or r.brand_id <> shop or r.product_name <> 'Check shirt' or r.brand_name <> 'Order check' then
    raise exception 'new order is wrong: %', r;
  end if;

  perform order_check.must_fail('shopper sets the first status', format(
    $q$insert into public.product_orders (product_id, unit_price, total_amount, customer_name, customer_phone, customer_location, status)
       values (%L, 0, 0, 'Sam', '70123456', 'Beirut', 'delivered')$q$, item));
  perform order_check.must_fail('shopper orders as someone else', format(
    $q$insert into public.product_orders (product_id, unit_price, total_amount, customer_name, customer_phone, customer_location, user_id)
       values (%L, 0, 0, 'Sam', '70123456', 'Beirut', %L)$q$, item, other));
  perform order_check.must_fail('shopper edits the total', format('update public.product_orders set total_amount = 1 where id = %L', o));
  perform order_check.must_fail('shopper deletes an order', format('delete from public.product_orders where id = %L', o));
  update public.product_orders set status = 'delivered' where id = o;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'shopper changed a status'; end if;

  insert into public.product_orders (product_id, unit_price, total_amount, customer_name, customer_phone, customer_location)
  values (item, 0, 0, 'Sam', '70123456', 'Beirut') returning id into o2;
  perform public.cancel_my_order(o2);
  insert into public.product_orders (product_id, unit_price, total_amount, customer_name, customer_phone, customer_location)
  values (item, 0, 0, 'Sam', '70123456', 'Beirut') returning id into o3;

  perform order_check.act_as(other);
  select count(*) into n from public.product_orders where id = o;
  if n <> 0 then raise exception 'another shopper can see the order'; end if;
  perform order_check.must_fail('someone else cancels it', format('select public.cancel_my_order(%L)', o));

  perform order_check.act_as(rival);
  update public.product_orders set status = 'confirmed' where id = o;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'another brand changed the order'; end if;

  -- The brand.
  perform order_check.act_as(seller);
  update public.product_orders set status = 'confirmed' where id = o;
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'brand could not confirm its order'; end if;
  perform order_check.must_fail('brand goes back', format($q$update public.product_orders set status = 'pending' where id = %L$q$, o));
  update public.product_orders set status = 'shipped' where id = o;
  perform order_check.must_fail('brand cancels a shipped order', format($q$update public.product_orders set status = 'cancelled' where id = %L$q$, o));
  update public.product_orders set status = 'delivered' where id = o;
  perform order_check.must_fail('brand reopens a cancelled order', format($q$update public.product_orders set status = 'confirmed' where id = %L$q$, o2));
  update public.product_orders set status = 'cancelled' where id = o3;
  perform order_check.must_fail('brand edits the total', format('update public.product_orders set total_amount = 999 where id = %L', o));
  perform order_check.must_fail('brand edits the customer', format($q$update public.product_orders set customer_name = 'x' where id = %L$q$, o));
  perform order_check.must_fail('brand marks it read for admins', format('update public.product_orders set is_read_by_admin = true where id = %L', o));
  perform order_check.must_fail('brand deletes an order', format('delete from public.product_orders where id = %L', o));

  -- The admin can correct a mistake, but not the money.
  perform order_check.act_as(boss);
  update public.product_orders set status = 'shipped', is_read_by_admin = true where id = o;
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'admin could not correct a status'; end if;
  perform order_check.must_fail('admin edits the total', format('update public.product_orders set total_amount = 1 where id = %L', o));
  perform order_check.must_fail('admin deletes an order', format('delete from public.product_orders where id = %L', o));

  -- Deleting the product from the portal keeps the order.
  perform order_check.act_as(seller);
  delete from public.brand_products where id = item;
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'brand could not delete its product'; end if;
  select * into r from public.product_orders where id = o;
  if r.id is null or r.product_id is not null or r.product_name <> 'Check shirt' or r.total_amount <> 100
     or r.customer_name <> 'Sam' then
    raise exception 'order did not survive its product: %', r;
  end if;

  perform order_check.as_owner();
  delete from public.brands where id = shop;
  delete from public.users where id = shopper;
  select * into r from public.product_orders where id = o;
  if r.id is null or r.brand_id is not null or r.brand_name <> 'Order check' or r.user_id is not null
     or r.total_amount <> 100 or r.customer_name <> 'Deleted account' or r.customer_phone <> '---' then
    raise exception 'order did not survive its brand and shopper: %', r;
  end if;

  raise notice 'All order checks passed.';
end $$;

rollback;
