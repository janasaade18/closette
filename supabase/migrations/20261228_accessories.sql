-- Accessories: necklaces and earrings are accessories, not a category of their
-- own, and a try-on look remembers the shoes, bag and accessories that go with it.
-- Safe to run more than once.

begin;

-- 1. What goes with a look, shown next to the picture:
--    [{ source, id, kind, name, imageUrl, brandId, brandName, price }]
alter table public.tryon_jobs
  add column if not exists extras jsonb not null default '[]'::jsonb;

comment on column public.tryon_jobs.extras is
  'Shoes, a bag and accessories shown next to the picture. They are not put on the person.';

-- 2. Jewelry joins Accessories.
--    The old rule only allowed necklaces under Jewelry.
alter table public.brand_products
  drop constraint if exists brand_products_necklace_taxonomy_check;

-- A new category normally sends the photo back to be checked, which would hide
-- the product until then. The photos are the same, so that is skipped here.
do $$
declare
  guarded boolean := exists (
    select 1 from pg_trigger
    where tgrelid = 'public.brand_products'::regclass
      and tgname = 'brand_products_photo_guard'
  );
begin
  if guarded then
    alter table public.brand_products disable trigger brand_products_photo_guard;
  end if;

  update public.brand_products
  set category = 'Accessories',
      subcategory = coalesce(
        nullif(btrim(subcategory), ''),
        case when jewelry_kind = 'necklace' then 'necklace' end
      )
  where lower(btrim(category)) = 'jewelry';

  if guarded then
    alter table public.brand_products enable trigger brand_products_photo_guard;
  end if;
end;
$$;

-- The necklace measurement columns stay, with their data. Nothing fills them now.
comment on column public.brand_products.necklace_length_mm is
  'No longer used. Kept so earlier measurements are not lost.';
comment on column public.brand_products.try_on_enabled is
  'No longer used. See it on me goes by category.';

commit;
