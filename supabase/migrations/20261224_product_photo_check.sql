-- Every product photo is checked before the product reaches the app. The API
-- (src/products) decides, a Closette admin can overrule it, and brands can't.
-- Apply after 20261223_protect_orders.sql. Safe to run again.

begin;

-- =============================================================================
-- 1. The answer, stored on the product
-- =============================================================================
-- Products that are already in the shop start as approved, with no check date.
-- New products start as pending.
alter table public.brand_products
  add column if not exists photo_status text not null default 'approved';
alter table public.brand_products
  alter column photo_status set default 'pending';

alter table public.brand_products
  -- [{ "code": "full_outfit", "message": "..." }], shown to the brand.
  add column if not exists photo_reasons jsonb not null default '[]'::jsonb,
  add column if not exists photo_tips jsonb not null default '[]'::jsonb,
  add column if not exists photo_checked_at timestamptz,
  -- The admin who overruled the check. Null when the check decided.
  add column if not exists photo_decided_by uuid references public.users (id) on delete set null,
  -- "Check this one again", without hiding it while it waits.
  add column if not exists photo_check_requested boolean not null default false,
  -- The link the photo came from. The app shows our own checked copy.
  add column if not exists photo_source_url text,
  -- True when type, color and pattern were read from the photo, so a new photo
  -- may replace them. Details typed by a person are never replaced.
  add column if not exists details_detected boolean not null default false;

alter table public.brand_products
  drop constraint if exists brand_products_photo_status_check;
alter table public.brand_products
  add constraint brand_products_photo_status_check
  check (photo_status in ('pending', 'approved', 'rejected', 'review'));

create index if not exists brand_products_photo_waiting_idx
  on public.brand_products (created_at)
  where photo_status = 'pending' or photo_check_requested;

-- =============================================================================
-- 2. Only the check and admins decide
-- =============================================================================
create or replace function public.brand_products_photo_guard()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  caller text := coalesce(auth.role(), '');
begin
  -- The API stores its answer.
  if caller = 'service_role' then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.photo_status := 'pending';
    new.photo_reasons := '[]'::jsonb;
    new.photo_tips := '[]'::jsonb;
    new.photo_checked_at := null;
    new.photo_decided_by := null;
    new.photo_check_requested := false;
    new.photo_source_url := null;
    new.details_detected := false;
    return new;
  end if;

  -- A new photo, or a new category for the same photo, needs a new answer.
  if new.image_path is distinct from old.image_path
     or new.image_url is distinct from old.image_url
     or new.category is distinct from old.category then
    new.photo_status := 'pending';
    new.photo_reasons := '[]'::jsonb;
    new.photo_tips := '[]'::jsonb;
    new.photo_checked_at := null;
    new.photo_decided_by := null;
    new.photo_check_requested := false;
    new.photo_source_url := null;
    new.details_detected := old.details_detected;
    return new;
  end if;

  if caller = 'authenticated' and not public.is_admin() then
    if (new.photo_status, new.photo_reasons, new.photo_tips, new.photo_checked_at,
        new.photo_decided_by, new.photo_source_url)
       is distinct from
       (old.photo_status, old.photo_reasons, old.photo_tips, old.photo_checked_at,
        old.photo_decided_by, old.photo_source_url)
       or new.photo_check_requested is distinct from old.photo_check_requested then
      raise exception 'only_closette_approves_photos' using errcode = '42501';
    end if;
    -- Someone typed the details, so they are no longer the detected ones.
    if (new.subcategory, new.primary_color, new.secondary_colors, new.pattern)
       is distinct from
       (old.subcategory, old.primary_color, old.secondary_colors, old.pattern) then
      new.details_detected := false;
    else
      new.details_detected := old.details_detected;
    end if;
    return new;
  end if;

  if caller = 'authenticated' and new.photo_status is distinct from old.photo_status then
    if new.photo_status not in ('approved', 'rejected') then
      raise exception 'choose_approved_or_rejected' using errcode = 'P0001';
    end if;
    if new.photo_status = 'rejected' and jsonb_array_length(new.photo_reasons) = 0 then
      raise exception 'rejection_needs_a_reason' using errcode = 'P0001';
    end if;
    if new.photo_status = 'approved' then
      new.photo_reasons := '[]'::jsonb;
    end if;
    new.photo_decided_by := auth.uid();
    new.photo_checked_at := now();
    new.photo_check_requested := false;
  end if;
  return new;
end;
$$;

drop trigger if exists brand_products_photo_guard on public.brand_products;
create trigger brand_products_photo_guard
before insert or update on public.brand_products
for each row
execute function public.brand_products_photo_guard();

create or replace function public.audit_product_photo()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
  values (
    auth.uid(),
    case new.photo_status when 'approved' then 'product_photo_approved' else 'product_photo_rejected' end,
    'product',
    new.id,
    jsonb_strip_nulls(jsonb_build_object(
      'name', new.name,
      'brand_id', new.brand_id,
      'reason', new.photo_reasons -> 0 ->> 'message'
    ))
  );
  return new;
end;
$$;

drop trigger if exists audit_product_photo on public.brand_products;
create trigger audit_product_photo
after update on public.brand_products
for each row
when (
  old.photo_status is distinct from new.photo_status
  and new.photo_status in ('approved', 'rejected')
  and new.photo_decided_by is not null
)
execute function public.audit_product_photo();

-- =============================================================================
-- 3. Shoppers only see approved products
-- =============================================================================
-- Orders check the product as the shopper, so a rejected product can't be
-- ordered from an old cart either.
drop policy if exists brand_products_public_select on public.brand_products;
create policy brand_products_public_select
on public.brand_products
for select
to authenticated
using (
  is_active = true
  and hidden_by_admin = false
  and photo_status = 'approved'
  and exists (
    select 1
    from public.brands
    where brands.id = brand_products.brand_id
      and brands.is_active = true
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
      and p.hidden_by_admin = false
      and p.photo_status = 'approved'
  )
);

-- "Live products" on the admin dashboard counts what shoppers can see.
create or replace function public.admin_dashboard_summary(
  p_from timestamptz,
  p_to timestamptz
)
returns table (
  total_users bigint,
  active_brands bigint,
  live_products bigint,
  buy_clicks_30d bigint,
  try_ons_30d bigint,
  pending_applications bigint,
  failed_tryons_today bigint
)
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  today_start timestamptz := date_trunc('day', now() at time zone 'UTC') at time zone 'UTC';
begin
  if not public.is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return query
  select
    (select count(*)::bigint from public.users) as total_users,
    (select count(*)::bigint from public.brands where is_active = true) as active_brands,
    (
      select count(*)::bigint
      from public.brand_products p
      join public.brands b on b.id = p.brand_id
      where p.is_active = true
        and p.hidden_by_admin = false
        and p.photo_status = 'approved'
        and b.is_active = true
    ) as live_products,
    (
      select count(*)::bigint
      from public.product_events
      where event_type = 'buy_click'
        and created_at >= p_from
        and created_at <= p_to
    ) as buy_clicks_30d,
    (
      select count(*)::bigint
      from public.product_events
      where event_type = 'try_on'
        and created_at >= p_from
        and created_at <= p_to
    ) as try_ons_30d,
    (
      select count(*)::bigint
      from public.brand_applications
      where status = 'pending'
    ) as pending_applications,
    (
      select count(*)::bigint
      from public.tryon_jobs
      where status = 'failed'
        and created_at >= today_start
    ) as failed_tryons_today;
end;
$$;

commit;
