-- Product sizes and brand-corrected detected fields on public.brand_products.
-- No RLS change: owners already update their own products through
-- brand_products_owner_all, and admins through brand_products_admin_all.

create or replace function public.brand_products_sizes_valid(input_sizes text[])
returns boolean
language sql
immutable
set search_path = public
as $$
  select input_sizes is not null
    and not exists (
      select 1
      from unnest(input_sizes) as item
      where item is null
         or not (
           item = any(array['XS', 'S', 'M', 'L', 'XL'])
           or item ~ '^(3[4-9]|4[0-8])(\.5)?$'
         )
    );
$$;

alter table public.brand_products
  add column if not exists sizes text[] not null default '{}',
  add column if not exists corrected_fields text[] not null default '{}';

alter table public.brand_products
  drop constraint if exists brand_products_sizes_check;

alter table public.brand_products
  add constraint brand_products_sizes_check
  check (public.brand_products_sizes_valid(sizes));

alter table public.brand_products
  drop constraint if exists brand_products_corrected_fields_check;

alter table public.brand_products
  add constraint brand_products_corrected_fields_check
  check (
    corrected_fields <@ array['subcategory', 'primary_color', 'pattern']::text[]
    and array_position(corrected_fields, null) is null
  );

comment on column public.brand_products.sizes is
  'Available sizes: letter sizes XS..XL or EU shoe sizes 34..48.5 (optional .5).';

comment on column public.brand_products.corrected_fields is
  'Detected detail fields the brand manually corrected (subcategory, primary_color, pattern). Background photo checks never overwrite these.';
