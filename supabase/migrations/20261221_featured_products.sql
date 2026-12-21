-- Featured brand products. A brand may feature at most 4 products.
-- Existing RLS is unchanged: owners already update their own products through
-- brand_products_owner_all, and brand_products_admin_all already lets admins
-- update any product. This migration does not add or replace policies.

alter table public.brand_products
  add column if not exists is_featured boolean not null default false,
  add column if not exists featured_at timestamptz;

create or replace function public.brand_products_featured_guard()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  featured_count integer;
begin
  -- Serialize feature changes for one brand so two requests cannot both pass the limit.
  if new.is_featured = true then
    perform pg_advisory_xact_lock(hashtext(new.brand_id::text));
  end if;

  -- featured_at is server-controlled. A client edit is ignored when is_featured did not change.
  if tg_op = 'UPDATE' and old.is_featured is not distinct from new.is_featured then
    new.featured_at = old.featured_at;
    return new;
  end if;

  if new.is_featured = true
     and (tg_op = 'INSERT' or old.is_featured is distinct from true) then
    select count(*)
      into featured_count
    from public.brand_products
    where brand_id = new.brand_id
      and is_featured = true
      and id is distinct from new.id;

    if featured_count >= 4 then
      raise exception 'featured_limit_reached'
        using errcode = 'P0001',
              hint = 'Unfeature one to feature this.';
    end if;

    new.featured_at = now();
  end if;

  if new.is_featured = false then
    new.featured_at = null;
  end if;

  return new;
end;
$$;

drop trigger if exists brand_products_featured_guard on public.brand_products;

create trigger brand_products_featured_guard
before insert or update on public.brand_products
for each row
execute function public.brand_products_featured_guard();

create index if not exists brand_products_featured_idx
  on public.brand_products (featured_at desc)
  where is_featured = true;

comment on column public.brand_products.is_featured is
  'True when the brand owner or an admin features this product. At most 4 featured products per brand.';

comment on column public.brand_products.featured_at is
  'Set when the product is featured. Cleared when it is unfeatured.';
