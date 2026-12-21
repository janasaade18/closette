-- Product buy link and append-only buy-click events.
-- No RLS change on brand_products: owners already update their own products
-- through brand_products_owner_all, and admins through brand_products_admin_all.

alter table public.brand_products
  add column if not exists affiliate_url text;

alter table public.brand_products
  drop constraint if exists brand_products_affiliate_url_check;

alter table public.brand_products
  add constraint brand_products_affiliate_url_check
  check (
    affiliate_url is null
    or (
      affiliate_url ~* '^https://[^\s]+$'
      and char_length(affiliate_url) <= 2048
    )
  );

comment on column public.brand_products.affiliate_url is
  'Brand product page opened by Buy in the app. https only.';

create table if not exists public.product_events (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.brand_products (id) on delete cascade,
  brand_id uuid not null references public.brands (id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  event_type text not null check (event_type in ('buy_click')),
  source text check (
    source is null
    or source in ('shop', 'home', 'featured', 'brand_page', 'miroir')
  ),
  created_at timestamptz not null default now()
);

create index if not exists product_events_brand_created_idx
  on public.product_events (brand_id, created_at desc);

create index if not exists product_events_product_created_idx
  on public.product_events (product_id, created_at desc);

create or replace function public.product_events_set_brand()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  -- Ignore the client brand_id so it cannot be faked.
  select brand_id
    into new.brand_id
  from public.brand_products
  where id = new.product_id;

  if new.brand_id is null then
    raise exception 'product_not_found';
  end if;

  return new;
end;
$$;

drop trigger if exists product_events_set_brand on public.product_events;

create trigger product_events_set_brand
before insert on public.product_events
for each row
execute function public.product_events_set_brand();

alter table public.product_events enable row level security;

drop policy if exists product_events_insert_own on public.product_events;
create policy product_events_insert_own
on public.product_events
for insert
to authenticated
with check (
  user_id = auth.uid()
  and exists (
    select 1
    from public.brand_products p
    join public.brands b on b.id = p.brand_id
    where p.id = product_id
      and p.is_active
      and b.is_active
  )
);


drop policy if exists product_events_admin_select on public.product_events;
create policy product_events_admin_select
on public.product_events
for select
to authenticated
using (public.is_admin());

-- Events are append-only. No update or delete policies.

grant select, insert on public.product_events to authenticated;
