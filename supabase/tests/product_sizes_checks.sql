-- Run after 20261223_product_sizes_corrections.sql.
-- Temporary product is inserted inside this transaction and rolled back.

begin;

do $$
declare
  brand uuid;
  product uuid;
begin
  select id into brand
  from public.brands
  order by created_at, id
  limit 1;

  if brand is null then
    raise exception 'Need at least one brand. Run the marketplace seed first.';
  end if;

  insert into public.brand_products (brand_id, name, description, sizes)
  values (brand, 'Sizes check', '[sizes-check]', array['S', 'M'])
  returning id into product;

  if not exists (
    select 1
    from public.brand_products
    where id = product
      and sizes = array['S', 'M']
  ) then
    raise exception 'letter sizes {S,M} were rejected';
  end if;

  update public.brand_products
  set sizes = array['38', '39.5']
  where id = product;

  if not exists (
    select 1
    from public.brand_products
    where id = product
      and sizes = array['38', '39.5']
  ) then
    raise exception 'EU shoe sizes {38,39.5} were rejected';
  end if;

  begin
    update public.brand_products set sizes = array['XXL'] where id = product;
    raise exception '{XXL} was accepted';
  exception
    when check_violation then null;
  end;

  begin
    update public.brand_products set sizes = array['50'] where id = product;
    raise exception '{50} was accepted';
  exception
    when check_violation then null;
  end;

  begin
    update public.brand_products set sizes = array['m'] where id = product;
    raise exception 'lowercase {m} was accepted';
  exception
    when check_violation then null;
  end;

  update public.brand_products
  set corrected_fields = array['subcategory', 'primary_color', 'pattern']
  where id = product;

  begin
    update public.brand_products set corrected_fields = array['price'] where id = product;
    raise exception 'invalid corrected_fields value was accepted';
  exception
    when check_violation then null;
  end;
end $$;

rollback;
