-- Orders can be trusted: nobody but the database sets prices, brands or a first
-- status, and an order outlives the product, brand and shopper it came from.
-- Apply after every 20261222_*.sql file. Safe to run again.

begin;

-- =============================================================================
-- 1. Keep orders when the product, brand or shopper is deleted
-- =============================================================================
alter table public.product_orders
  add column if not exists product_name text,
  add column if not exists brand_name text,
  add column if not exists updated_at timestamptz not null default now();

update public.product_orders o
set product_name = coalesce(o.product_name, p.name),
    brand_name = coalesce(o.brand_name, b.name)
from public.brand_products p
join public.brands b on b.id = p.brand_id
where p.id = o.product_id
  and (o.product_name is null or o.brand_name is null);

alter table public.product_orders
  alter column product_id drop not null,
  alter column brand_id drop not null,
  alter column user_id drop not null;

alter table public.product_orders
  drop constraint if exists product_orders_product_id_fkey,
  drop constraint if exists product_orders_brand_id_fkey,
  drop constraint if exists product_orders_user_id_fkey;

alter table public.product_orders
  add constraint product_orders_product_id_fkey
    foreign key (product_id) references public.brand_products (id) on delete set null,
  add constraint product_orders_brand_id_fkey
    foreign key (brand_id) references public.brands (id) on delete set null,
  add constraint product_orders_user_id_fkey
    foreign key (user_id) references public.users (id) on delete set null;

-- Save the names on each new order. Runs after product_orders_prepare (triggers
-- fire in name order), which has already filled in brand_id and the price.
create or replace function public.product_orders_remember_names()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  select p.name, b.name
  into new.product_name, new.brand_name
  from public.brand_products p
  join public.brands b on b.id = p.brand_id
  where p.id = new.product_id;
  return new;
end;
$$;

drop trigger if exists product_orders_remember_names on public.product_orders;
create trigger product_orders_remember_names
before insert on public.product_orders
for each row
execute function public.product_orders_remember_names();

-- =============================================================================
-- 2. Who can change what
-- =============================================================================
-- Shoppers send the item, quantity and delivery details. unit_price and
-- total_amount are accepted because the app sends them, but the database
-- replaces them with the real price.
revoke all on public.product_orders from anon, authenticated;
grant select on public.product_orders to authenticated;
grant insert (
  product_id, quantity, unit_price, total_amount,
  customer_name, customer_phone, customer_location, customer_email, notes
) on public.product_orders to authenticated;
grant update (status, is_read_by_admin) on public.product_orders to authenticated;

drop policy if exists product_orders_insert_own on public.product_orders;
create policy product_orders_insert_own
on public.product_orders
for insert
to authenticated
with check (user_id = (select auth.uid()) and status = 'pending');

-- "For all" also let brands and admins delete orders.
drop policy if exists product_orders_brand_owner_all on public.product_orders;
drop policy if exists product_orders_update_brand_owner on public.product_orders;
drop policy if exists product_orders_brand_owner_select on public.product_orders;
create policy product_orders_brand_owner_select
on public.product_orders
for select
to authenticated
using (brand_id = (select public.current_brand_id()));

drop policy if exists product_orders_brand_owner_update on public.product_orders;
create policy product_orders_brand_owner_update
on public.product_orders
for update
to authenticated
using (brand_id = (select public.current_brand_id()))
with check (brand_id = (select public.current_brand_id()));

drop policy if exists product_orders_admin_all on public.product_orders;
drop policy if exists product_orders_admin_select on public.product_orders;
create policy product_orders_admin_select
on public.product_orders
for select
to authenticated
using ((select public.is_admin()));

drop policy if exists product_orders_admin_update on public.product_orders;
create policy product_orders_admin_update
on public.product_orders
for update
to authenticated
using ((select public.is_admin()))
with check ((select public.is_admin()));

-- =============================================================================
-- 3. Brands move an order forward, never back
-- =============================================================================
create or replace function public.product_orders_guard_update()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  steps constant text[] := array['pending', 'confirmed', 'shipped', 'delivered'];
begin
  -- A deleted account keeps its orders, but not the person's contact details.
  if old.user_id is not null and new.user_id is null then
    new.customer_name := 'Deleted account';
    new.customer_phone := '---';
    new.customer_location := '---';
    new.customer_email := null;
    new.notes := null;
  end if;

  new.updated_at := now();

  -- Only people using the app are limited. cancel_my_order, the server and
  -- "on delete set null" run as the database owner.
  if current_user not in ('anon', 'authenticated') or public.is_admin() then
    return new;
  end if;

  if new.is_read_by_admin is distinct from old.is_read_by_admin then
    raise exception 'only_admins_mark_orders_read' using errcode = '42501';
  end if;

  if new.status is distinct from old.status then
    if new.status = 'cancelled' then
      if old.status not in ('pending', 'confirmed') then
        raise exception 'order_status_not_allowed' using errcode = 'P0001';
      end if;
    elsif old.status = 'cancelled'
      or array_position(steps, new.status) < array_position(steps, old.status) then
      raise exception 'order_status_not_allowed' using errcode = 'P0001';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists product_orders_guard_update on public.product_orders;
create trigger product_orders_guard_update
before update on public.product_orders
for each row
execute function public.product_orders_guard_update();

revoke all on function public.cancel_my_order(uuid) from public, anon;
grant execute on function public.cancel_my_order(uuid) to authenticated;

commit;
