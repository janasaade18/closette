-- Phase 0 necklace AI measurement fields for brand products.
-- Display image stays on image_path / image_url. Measurement image is optional.

alter table public.brand_products
  add column if not exists jewelry_kind text,
  add column if not exists necklace_length_mm double precision,
  add column if not exists necklace_width_mm double precision,
  add column if not exists pendant_diameter_mm double precision,
  add column if not exists measure_image_path text,
  add column if not exists try_on_asset_url text,
  add column if not exists try_on_enabled boolean not null default false,
  add column if not exists measure_confidence double precision,
  add column if not exists measure_status text,
  add column if not exists measure_model_version text;

alter table public.brand_products
  drop constraint if exists brand_products_measure_status_check;

alter table public.brand_products
  add constraint brand_products_measure_status_check
  check (
    measure_status is null
    or measure_status in ('pending', 'detected', 'confirmed', 'manual', 'failed')
  );

alter table public.brand_products
  drop constraint if exists brand_products_jewelry_kind_check;

alter table public.brand_products
  add constraint brand_products_jewelry_kind_check
  check (jewelry_kind is null or jewelry_kind in ('necklace'));

alter table public.brand_products
  drop constraint if exists brand_products_measure_confidence_check;

alter table public.brand_products
  add constraint brand_products_measure_confidence_check
  check (
    measure_confidence is null
    or (measure_confidence >= 0 and measure_confidence <= 1)
  );

comment on column public.brand_products.jewelry_kind is
  'Phase 0: necklace when product is jewelry.';
comment on column public.brand_products.necklace_length_mm is
  'Confirmed wearable chain length in mm (excl. pendant). Image-based estimate until brand confirms.';
comment on column public.brand_products.measure_image_path is
  'Optional dedicated measurement photo in brand-product-images; Shop uses image_path/image_url only.';
comment on column public.brand_products.try_on_enabled is
  'Future AR eligibility; true only when necklace measurements are confirmed or manual.';
comment on column public.brand_products.measure_status is
  'pending | detected | confirmed | manual | failed';
