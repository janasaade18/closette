-- How a piece sits on the body: fitted, regular or oversized. Muse uses it to
-- balance an outfit's proportions. Null means nobody was asked, and counts as
-- regular. Shoes and accessories have none.
--
-- Safe to run more than once. Run it before the app and backend that use it.

begin;

alter table public.garments add column if not exists fit text;
alter table public.garments drop constraint if exists garments_fit_check;
alter table public.garments
  add constraint garments_fit_check check (fit in ('fitted', 'regular', 'oversized'));

alter table public.brand_products add column if not exists fit text;
alter table public.brand_products drop constraint if exists brand_products_fit_check;
alter table public.brand_products
  add constraint brand_products_fit_check check (fit in ('fitted', 'regular', 'oversized'));

commit;

-- The API keeps a list of columns. This makes it read the new ones right away.
notify pgrst, 'reload schema';
