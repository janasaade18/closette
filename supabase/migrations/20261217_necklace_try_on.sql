-- Necklace try-on columns on brand_products, plus a public overlay bucket.
-- Idempotent. Does not rewrite existing rows or replace existing RLS policies.
-- Owners and admins already insert/update every column through
-- brand_products_owner_all and brand_products_admin_all.
-- brand_products_public_select still exposes active products, including these columns.

-- 20261215 already adds these as double precision. IF NOT EXISTS leaves that type alone.
alter table public.brand_products
  add column if not exists jewelry_kind text,
  add column if not exists necklace_length_mm double precision,
  add column if not exists necklace_width_mm double precision,
  add column if not exists pendant_diameter_mm double precision,
  add column if not exists try_on_asset_url text,
  add column if not exists try_on_enabled boolean default false;

update public.brand_products
set try_on_enabled = false
where try_on_enabled is null;

alter table public.brand_products
  alter column try_on_enabled set default false;

alter table public.brand_products
  alter column try_on_enabled set not null;

alter table public.brand_products
  drop constraint if exists brand_products_jewelry_kind_check;
alter table public.brand_products
  add constraint brand_products_jewelry_kind_check
  check (jewelry_kind is null or jewelry_kind in ('necklace'));

alter table public.brand_products
  drop constraint if exists brand_products_necklace_length_mm_check;
alter table public.brand_products
  add constraint brand_products_necklace_length_mm_check
  check (
    necklace_length_mm is null
    or (necklace_length_mm >= 250 and necklace_length_mm <= 1200)
  );

alter table public.brand_products
  drop constraint if exists brand_products_necklace_width_mm_check;
alter table public.brand_products
  add constraint brand_products_necklace_width_mm_check
  check (
    necklace_width_mm is null
    or (necklace_width_mm >= 0.3 and necklace_width_mm <= 30)
  );

alter table public.brand_products
  drop constraint if exists brand_products_pendant_diameter_mm_check;
alter table public.brand_products
  add constraint brand_products_pendant_diameter_mm_check
  check (
    pendant_diameter_mm is null
    or (pendant_diameter_mm >= 1 and pendant_diameter_mm <= 100)
  );

alter table public.brand_products
  drop constraint if exists brand_products_try_on_asset_url_check;
alter table public.brand_products
  add constraint brand_products_try_on_asset_url_check
  check (
    try_on_asset_url is null
    or (
      try_on_asset_url ~* '^https://'
      and regexp_replace(try_on_asset_url, '\?.*$', '') ~* '\.(png|webp)$'
    )
  );

-- Dropped for good. The mobile form sets try_on_enabled without an overlay URL.
-- The try-on API rejects a missing asset with 422 try_on_asset_missing.
alter table public.brand_products
  drop constraint if exists brand_products_try_on_ready_check;

alter table public.brand_products
  drop constraint if exists brand_products_necklace_taxonomy_check;
alter table public.brand_products
  add constraint brand_products_necklace_taxonomy_check
  check (
    jewelry_kind is distinct from 'necklace'
    or (category = 'Jewelry' and subcategory = 'necklace')
  );

alter table public.brand_products
  drop constraint if exists brand_products_necklace_measurements_check;
alter table public.brand_products
  add constraint brand_products_necklace_measurements_check
  check (
    jewelry_kind = 'necklace'
    or (
      necklace_length_mm is null
      and necklace_width_mm is null
      and pendant_diameter_mm is null
    )
  );

comment on column public.brand_products.jewelry_kind is
  'Phase 1 jewelry kind. Only necklace is supported. Null on ordinary catalog products.';

comment on column public.brand_products.necklace_length_mm is
  'Necklace length in millimetres, clasp to clasp along the chain. Null unless jewelry_kind is necklace. Allowed range 250 to 1200.';

comment on column public.brand_products.necklace_width_mm is
  'Chain or band width in millimetres. Null unless jewelry_kind is necklace. Allowed range 0.3 to 30.';

comment on column public.brand_products.pendant_diameter_mm is
  'Pendant or stone diameter in millimetres. Null when there is no pendant. Allowed range 1 to 100.';

comment on column public.brand_products.try_on_asset_url is
  'Public https URL of the transparent PNG or WebP overlay for live try-on. This is not the product photo. The file extension is checked after the query string is removed.';

comment on column public.brand_products.try_on_enabled is
  'Shop try-on flag. The mobile form sets true when necklace measurements are confirmed or manual, even if try_on_asset_url is still null. GET /brands/products/:id/try-on returns 422 try_on_asset_missing until an https PNG or WebP overlay URL is stored. Follow-up: the form should only enable try-on when that overlay exists.';

insert into storage.buckets (id, name, public)
values ('try-on-assets', 'try-on-assets', true)
on conflict (id) do update set public = true;

drop policy if exists try_on_assets_public_read on storage.objects;
create policy try_on_assets_public_read
on storage.objects
for select
to public
using (bucket_id = 'try-on-assets');

drop policy if exists try_on_assets_owner_insert on storage.objects;
create policy try_on_assets_owner_insert
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'try-on-assets'
  and (storage.foldername(name))[1] = public.current_brand_id()::text
);

drop policy if exists try_on_assets_owner_update on storage.objects;
create policy try_on_assets_owner_update
on storage.objects
for update
to authenticated
using (
  bucket_id = 'try-on-assets'
  and (storage.foldername(name))[1] = public.current_brand_id()::text
)
with check (
  bucket_id = 'try-on-assets'
  and (storage.foldername(name))[1] = public.current_brand_id()::text
);

drop policy if exists try_on_assets_owner_delete on storage.objects;
create policy try_on_assets_owner_delete
on storage.objects
for delete
to authenticated
using (
  bucket_id = 'try-on-assets'
  and (storage.foldername(name))[1] = public.current_brand_id()::text
);

drop policy if exists try_on_assets_admin_write on storage.objects;
create policy try_on_assets_admin_write
on storage.objects
for all
to authenticated
using (bucket_id = 'try-on-assets' and public.is_admin())
with check (bucket_id = 'try-on-assets' and public.is_admin());
