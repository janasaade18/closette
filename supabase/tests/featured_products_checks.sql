-- Run after 20261221_featured_products.sql.
-- Uses two existing brands. Featured flags on those brands are cleared only
-- inside this transaction, then the new rows are rolled back.

begin;

do $$
declare
  brand_a uuid;
  brand_b uuid;
  product_ids uuid[] := array[]::uuid[];
  other_ids uuid[] := array[]::uuid[];
  featured_stamp timestamptz;
  kept_stamp timestamptz;
  i integer;
  new_id uuid;
begin
  select id into brand_a
  from public.brands
  order by created_at, id
  limit 1;

  select id into brand_b
  from public.brands
  where id is distinct from brand_a
  order by created_at, id
  limit 1;

  if brand_a is null or brand_b is null then
    raise exception 'Need two brands. Run the marketplace seed first.';
  end if;

  -- Clear featured flags for these brands so the limit checks start from zero.
  -- rollback restores the previous featured state.
  update public.brand_products
  set is_featured = false
  where brand_id in (brand_a, brand_b)
    and is_featured = true;

  for i in 1..5 loop
    insert into public.brand_products (brand_id, name, description)
    values (brand_a, 'Featured check A' || i, '[featured-check]')
    returning id into new_id;
    product_ids := product_ids || new_id;
  end loop;

  for i in 1..4 loop
    insert into public.brand_products (brand_id, name, description)
    values (brand_b, 'Featured check B' || i, '[featured-check]')
    returning id into new_id;
    other_ids := other_ids || new_id;
  end loop;

  update public.brand_products
  set is_featured = true
  where id = product_ids[1];

  select featured_at into featured_stamp
  from public.brand_products
  where id = product_ids[1];

  if featured_stamp is null then
    raise exception 'featuring did not set featured_at';
  end if;

  update public.brand_products
  set is_featured = false
  where id = product_ids[1];

  if exists (
    select 1
    from public.brand_products
    where id = product_ids[1]
      and (is_featured = true or featured_at is not null)
  ) then
    raise exception 'unfeaturing did not clear featured_at';
  end if;

  for i in 1..4 loop
    update public.brand_products
    set is_featured = true
    where id = product_ids[i];
  end loop;

  if (
    select count(*)
    from public.brand_products
    where brand_id = brand_a
      and is_featured = true
  ) <> 4 then
    raise exception 'brand could not feature 4 products';
  end if;

  begin
    update public.brand_products
    set is_featured = true
    where id = product_ids[5];
    raise exception 'fifth featured product was accepted';
  exception
    when raise_exception then
      if sqlerrm <> 'featured_limit_reached' then
        raise;
      end if;
  end;

  if exists (
    select 1
    from public.brand_products
    where id = product_ids[5]
      and is_featured = true
  ) then
    raise exception 'rejected feature still left the product featured';
  end if;

  update public.brand_products
  set is_featured = false
  where id = product_ids[1];

  update public.brand_products
  set is_featured = true
  where id = product_ids[5];

  if not exists (
    select 1
    from public.brand_products
    where id = product_ids[5]
      and is_featured = true
      and featured_at is not null
  ) then
    raise exception 'featuring another product failed after unfeaturing one';
  end if;

  for i in 1..4 loop
    update public.brand_products
    set is_featured = true
    where id = other_ids[i];
  end loop;

  if (
    select count(*)
    from public.brand_products
    where brand_id = brand_b
      and is_featured = true
  ) <> 4 then
    raise exception 'another brand could not feature its own 4 products';
  end if;

  select featured_at into featured_stamp
  from public.brand_products
  where id = product_ids[2];

  update public.brand_products
  set featured_at = timestamptz '2099-01-01'
  where id = product_ids[2];

  select featured_at into kept_stamp
  from public.brand_products
  where id = product_ids[2];

  if kept_stamp is distinct from featured_stamp then
    raise exception 'client edit of featured_at was accepted';
  end if;

  update public.brand_products
  set name = 'Featured check renamed'
  where id = product_ids[2];

  select featured_at into kept_stamp
  from public.brand_products
  where id = product_ids[2];

  if kept_stamp is distinct from featured_stamp then
    raise exception 'updating another column changed featured_at';
  end if;
end $$;

rollback;
