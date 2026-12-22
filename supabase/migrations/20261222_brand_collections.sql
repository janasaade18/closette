-- PORTAL-6: Brand collections (named, ordered groups of products).
-- Deleting a collection cascades only to brand_collection_products and never deletes products.

create table if not exists public.brand_collections (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references public.brands (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists brand_collections_brand_sort_idx
  on public.brand_collections (brand_id, sort_order asc, created_at asc);

create table if not exists public.brand_collection_products (
  collection_id uuid not null references public.brand_collections (id) on delete cascade,
  product_id uuid not null references public.brand_products (id) on delete cascade,
  sort_order integer not null default 0,
  primary key (collection_id, product_id)
);

create index if not exists brand_collection_products_collection_sort_idx
  on public.brand_collection_products (collection_id, sort_order asc);

create index if not exists brand_collection_products_product_idx
  on public.brand_collection_products (product_id);

create or replace function public.brand_collection_products_same_brand()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  collection_brand uuid;
  product_brand uuid;
begin
  select brand_id into collection_brand
  from public.brand_collections
  where id = new.collection_id;

  select brand_id into product_brand
  from public.brand_products
  where id = new.product_id;

  if collection_brand is null or product_brand is null or collection_brand <> product_brand then
    raise exception 'collection_product_brand_mismatch' using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists brand_collection_products_same_brand on public.brand_collection_products;

create trigger brand_collection_products_same_brand
before insert or update on public.brand_collection_products
for each row
execute function public.brand_collection_products_same_brand();

alter table public.brand_collections enable row level security;
alter table public.brand_collection_products enable row level security;

drop policy if exists brand_collections_admin_all on public.brand_collections;
create policy brand_collections_admin_all
on public.brand_collections
for all
to authenticated
using ((select public.is_admin()))
with check ((select public.is_admin()));

drop policy if exists brand_collections_owner_all on public.brand_collections;
create policy brand_collections_owner_all
on public.brand_collections
for all
to authenticated
using (brand_id = (select public.current_brand_id()))
with check (brand_id = (select public.current_brand_id()));

drop policy if exists brand_collections_public_select on public.brand_collections;
create policy brand_collections_public_select
on public.brand_collections
for select
to authenticated
using (
  exists (
    select 1
    from public.brands b
    where b.id = brand_collections.brand_id
      and b.is_active = true
  )
);

drop policy if exists brand_collection_products_admin_all on public.brand_collection_products;
create policy brand_collection_products_admin_all
on public.brand_collection_products
for all
to authenticated
using ((select public.is_admin()))
with check ((select public.is_admin()));

drop policy if exists brand_collection_products_owner_all on public.brand_collection_products;
create policy brand_collection_products_owner_all
on public.brand_collection_products
for all
to authenticated
using (
  exists (
    select 1
    from public.brand_collections c
    where c.id = brand_collection_products.collection_id
      and c.brand_id = (select public.current_brand_id())
  )
)
with check (
  exists (
    select 1
    from public.brand_collections c
    where c.id = brand_collection_products.collection_id
      and c.brand_id = (select public.current_brand_id())
  )
);

drop policy if exists brand_collection_products_public_select on public.brand_collection_products;
create policy brand_collection_products_public_select
on public.brand_collection_products
for select
to authenticated
using (
  exists (
    select 1
    from public.brand_collections c
    join public.brands b on b.id = c.brand_id
    join public.brand_products p on p.id = brand_collection_products.product_id
    where c.id = brand_collection_products.collection_id
      and b.is_active = true
      and p.is_active = true
  )
);

grant select, insert, update, delete on public.brand_collections to authenticated;
grant select, insert, update, delete on public.brand_collection_products to authenticated;
