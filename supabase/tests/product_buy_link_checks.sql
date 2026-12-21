-- Run after 20261221_product_buy_link.sql.
-- Temporary product and events are inserted inside this transaction and rolled back.
-- RLS cannot be fully tested as postgres in the SQL editor: that role bypasses
-- row level security. These checks cover the column constraint and the brand_id trigger.

begin;

do $$
declare
  brand uuid;
  other_brand uuid;
  product uuid;
  actor uuid;
  stored_brand uuid;
  long_url text;
begin
  select id into brand
  from public.brands
  order by created_at, id
  limit 1;

  select id into other_brand
  from public.brands
  where id is distinct from brand
  order by created_at, id
  limit 1;

  select id into actor
  from auth.users
  order by created_at, id
  limit 1;

  if brand is null or other_brand is null then
    raise exception 'Need two brands. Run the marketplace seed first.';
  end if;
  if actor is null then
    raise exception 'Need one auth user to record a product event.';
  end if;

  insert into public.brand_products (brand_id, name, description, affiliate_url)
  values (brand, 'Buy link check', '[buy-link-check]', 'https://brand.com/p/1')
  returning id into product;

  if not exists (
    select 1
    from public.brand_products
    where id = product
      and affiliate_url = 'https://brand.com/p/1'
  ) then
    raise exception 'https affiliate_url was rejected';
  end if;

  update public.brand_products
  set affiliate_url = null
  where id = product;

  if exists (
    select 1
    from public.brand_products
    where id = product
      and affiliate_url is not null
  ) then
    raise exception 'null affiliate_url was rejected';
  end if;

  begin
    update public.brand_products set affiliate_url = 'http://brand.com' where id = product;
    raise exception 'http affiliate_url was accepted';
  exception
    when check_violation then null;
  end;

  begin
    update public.brand_products set affiliate_url = 'brand.com' where id = product;
    raise exception 'bare affiliate_url was accepted';
  exception
    when check_violation then null;
  end;

  begin
    update public.brand_products set affiliate_url = 'javascript:alert(1)' where id = product;
    raise exception 'javascript affiliate_url was accepted';
  exception
    when check_violation then null;
  end;

  begin
    update public.brand_products set affiliate_url = 'https://has space.com' where id = product;
    raise exception 'affiliate_url with a space was accepted';
  exception
    when check_violation then null;
  end;

  long_url := 'https://' || repeat('a', 2041);
  if char_length(long_url) <> 2049 then
    raise exception 'test URL length is wrong';
  end if;

  begin
    update public.brand_products set affiliate_url = long_url where id = product;
    raise exception '2049-char affiliate_url was accepted';
  exception
    when check_violation then null;
  end;

  insert into public.product_events (product_id, brand_id, user_id, event_type, source)
  values (product, other_brand, actor, 'buy_click', 'shop');

  select brand_id into stored_brand
  from public.product_events
  where product_id = product
    and user_id = actor
  order by created_at desc
  limit 1;

  if stored_brand is distinct from brand then
    raise exception 'product event kept the client brand_id';
  end if;

  begin
    insert into public.product_events (product_id, brand_id, user_id, event_type)
    values (product, brand, actor, 'view');
    raise exception 'event_type view was accepted';
  exception
    when check_violation then null;
  end;

  begin
    insert into public.product_events (product_id, brand_id, user_id, event_type)
    values ('00000000-0000-4000-8000-000000000099', brand, actor, 'buy_click');
    raise exception 'missing product was accepted';
  exception
    when raise_exception then
      if sqlerrm <> 'product_not_found' then
        raise;
      end if;
  end;
end $$;

rollback;
