-- PORTAL-7 follow-up: Out of stock flag, product orders with live admin notifications,
-- and per-brand / platform revenue analytics RPCs.

-- =============================================================================
-- 1. Out of stock on brand_products
-- =============================================================================
alter table public.brand_products
  add column if not exists out_of_stock boolean not null default false;

create index if not exists brand_products_out_of_stock_idx
  on public.brand_products (brand_id, out_of_stock)
  where out_of_stock = true;

-- =============================================================================
-- 2. Product orders + customer details + live admin notifications
-- =============================================================================
create table if not exists public.product_orders (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.brand_products (id) on delete cascade,
  brand_id uuid not null references public.brands (id) on delete cascade,
  user_id uuid not null default auth.uid() references public.users (id) on delete cascade,
  quantity integer not null default 1 check (quantity > 0 and quantity <= 99),
  unit_price numeric(10, 2) not null check (unit_price >= 0),
  total_amount numeric(10, 2) not null check (total_amount >= 0),
  customer_name text not null check (char_length(btrim(customer_name)) between 1 and 120),
  customer_phone text not null check (char_length(btrim(customer_phone)) between 3 and 40),
  customer_location text not null check (char_length(btrim(customer_location)) between 2 and 300),
  customer_email text,
  notes text check (notes is null or char_length(notes) <= 1000),
  status text not null default 'pending'
    check (status in ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')),
  is_read_by_admin boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists product_orders_created_idx
  on public.product_orders (created_at desc);

create index if not exists product_orders_brand_created_idx
  on public.product_orders (brand_id, created_at desc);

create index if not exists product_orders_unread_idx
  on public.product_orders (is_read_by_admin, created_at desc)
  where is_read_by_admin = false;

create or replace function public.product_orders_prepare()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  prod record;
  effective_price numeric(10, 2);
begin
  select
    p.brand_id,
    p.price,
    p.sale_price,
    p.sale_starts_at,
    p.sale_ends_at,
    p.is_active,
    p.hidden_by_admin,
    p.out_of_stock,
    b.is_active as brand_active
  into prod
  from public.brand_products p
  join public.brands b on b.id = p.brand_id
  where p.id = new.product_id;

  if not found or not prod.is_active or prod.hidden_by_admin or not prod.brand_active then
    raise exception 'product_unavailable' using errcode = 'P0001';
  end if;

  if prod.out_of_stock then
    raise exception 'product_out_of_stock' using errcode = 'P0001';
  end if;

  new.brand_id := prod.brand_id;

  if prod.sale_price is not null
     and prod.sale_starts_at is not null
     and prod.sale_ends_at is not null
     and now() >= prod.sale_starts_at
     and now() <= prod.sale_ends_at then
    effective_price := prod.sale_price;
  else
    effective_price := coalesce(prod.price, 0);
  end if;

  new.unit_price := effective_price;
  new.total_amount := round((effective_price * new.quantity)::numeric, 2);
  new.customer_name := btrim(new.customer_name);
  new.customer_phone := btrim(new.customer_phone);
  new.customer_location := btrim(new.customer_location);
  if new.customer_email is not null then
    new.customer_email := nullif(btrim(new.customer_email), '');
  end if;

  return new;
end;
$$;

drop trigger if exists product_orders_prepare on public.product_orders;
create trigger product_orders_prepare
before insert on public.product_orders
for each row
execute function public.product_orders_prepare();

alter table public.product_orders enable row level security;

drop policy if exists product_orders_insert_own on public.product_orders;
create policy product_orders_insert_own
on public.product_orders
for insert
to authenticated
with check (user_id = (select auth.uid()));

drop policy if exists product_orders_select_own on public.product_orders;
create policy product_orders_select_own
on public.product_orders
for select
to authenticated
using (user_id = (select auth.uid()));

drop policy if exists product_orders_brand_owner_all on public.product_orders;
create policy product_orders_brand_owner_all
on public.product_orders
for all
to authenticated
using (brand_id = (select public.current_brand_id()))
with check (brand_id = (select public.current_brand_id()));

drop policy if exists product_orders_admin_all on public.product_orders;
create policy product_orders_admin_all
on public.product_orders
for all
to authenticated
using ((select public.is_admin()))
with check ((select public.is_admin()));

grant select, insert, update on public.product_orders to authenticated;

-- =============================================================================
-- 3. Revenue analytics RPCs (per-brand & admin platform-wide with filters)
-- =============================================================================
create or replace function public.admin_revenue_by_brand(
  p_brand_id uuid default null,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table (
  brand_id uuid,
  brand_name text,
  order_count bigint,
  units_sold bigint,
  total_revenue numeric
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return query
  select
    b.id as brand_id,
    b.name as brand_name,
    count(o.id)::bigint as order_count,
    coalesce(sum(o.quantity), 0)::bigint as units_sold,
    coalesce(sum(o.total_amount), 0)::numeric as total_revenue
  from public.brands b
  left join public.product_orders o
    on o.brand_id = b.id
   and o.status <> 'cancelled'
   and (p_from is null or o.created_at >= p_from)
   and (p_to is null or o.created_at <= p_to)
  where (p_brand_id is null or b.id = p_brand_id)
  group by b.id, b.name
  order by total_revenue desc, order_count desc, b.name asc;
end;
$$;

create or replace function public.brand_revenue_summary(
  p_brand_id uuid,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table (
  order_count bigint,
  units_sold bigint,
  total_revenue numeric
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if not (public.is_admin() or p_brand_id = public.current_brand_id()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return query
  select
    count(o.id)::bigint as order_count,
    coalesce(sum(o.quantity), 0)::bigint as units_sold,
    coalesce(sum(o.total_amount), 0)::numeric as total_revenue
  from public.product_orders o
  where o.brand_id = p_brand_id
    and o.status <> 'cancelled'
    and (p_from is null or o.created_at >= p_from)
    and (p_to is null or o.created_at <= p_to);
end;
$$;

revoke all on function public.admin_revenue_by_brand(uuid, timestamptz, timestamptz) from public;
grant execute on function public.admin_revenue_by_brand(uuid, timestamptz, timestamptz) to authenticated;

revoke all on function public.brand_revenue_summary(uuid, timestamptz, timestamptz) from public;
grant execute on function public.brand_revenue_summary(uuid, timestamptz, timestamptz) to authenticated;

-- Add product_orders to Realtime publication for live order notifications!
do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'product_orders'
  ) then
    alter publication supabase_realtime add table public.product_orders;
  end if;
end;
$$;
