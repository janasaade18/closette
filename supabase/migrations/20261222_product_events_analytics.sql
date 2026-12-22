-- PORTAL-4 & PORTAL-5: Product event tracking and brand analytics RPCs.
-- Builds on 20261221_product_buy_link.sql (which created public.product_events
-- with event_type = 'buy_click').

alter table public.product_events
  alter column user_id drop not null;

alter table public.product_events
  drop constraint if exists product_events_event_type_check;

alter table public.product_events
  add constraint product_events_event_type_check
  check (event_type in ('view', 'buy_click', 'try_on', 'muse_suggested'));

alter table public.product_events
  drop constraint if exists product_events_source_check;

alter table public.product_events
  add constraint product_events_source_check
  check (
    source is null
    or source in (
      'shop',
      'home',
      'featured',
      'brand_page',
      'miroir',
      'product_sheet',
      'try_on',
      'muse',
      'daily'
    )
  );

create index if not exists product_events_brand_created_idx
  on public.product_events (brand_id, created_at desc);

create index if not exists product_events_brand_type_created_idx
  on public.product_events (brand_id, event_type, created_at desc);

drop policy if exists product_events_insert_own on public.product_events;
create policy product_events_insert_own
on public.product_events
for insert
to authenticated
with check (
  (user_id is null or user_id = (select auth.uid()))
  and exists (
    select 1
    from public.brand_products p
    join public.brands b on b.id = p.brand_id
    where p.id = product_id
      and p.is_active
      and b.is_active
  )
);

drop policy if exists product_events_brand_owner_select on public.product_events;
create policy product_events_brand_owner_select
on public.product_events
for select
to authenticated
using (brand_id = (select public.current_brand_id()));

drop policy if exists product_events_admin_select on public.product_events;
create policy product_events_admin_select
on public.product_events
for select
to authenticated
using ((select public.is_admin()));

-- Per-product event counts for one brand over an optional [p_from, p_to] window.
create or replace function public.brand_product_stats(
  p_brand_id uuid,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table (
  product_id uuid,
  product_name text,
  category text,
  is_active boolean,
  is_featured boolean,
  image_path text,
  image_url text,
  views bigint,
  buy_clicks bigint,
  try_ons bigint,
  muse_suggestions bigint
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if not (public.is_admin() or p_brand_id = public.current_brand_id()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return query
  select
    p.id as product_id,
    p.name as product_name,
    p.category,
    p.is_active,
    p.is_featured,
    p.image_path,
    p.image_url,
    count(e.id) filter (where e.event_type = 'view')::bigint as views,
    count(e.id) filter (where e.event_type = 'buy_click')::bigint as buy_clicks,
    count(e.id) filter (where e.event_type = 'try_on')::bigint as try_ons,
    count(e.id) filter (where e.event_type = 'muse_suggested')::bigint as muse_suggestions
  from public.brand_products p
  left join public.product_events e
    on e.product_id = p.id
   and e.brand_id = p_brand_id
   and (p_from is null or e.created_at >= p_from)
   and (p_to is null or e.created_at <= p_to)
  where p.brand_id = p_brand_id
  group by p.id, p.name, p.category, p.is_active, p.is_featured, p.image_path, p.image_url
  order by buy_clicks desc, views desc, p.name asc;
end;
$$;

-- Daily views and Buy clicks series for the brand dashboard over [p_from, p_to].
create or replace function public.brand_daily_event_series(
  p_brand_id uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns table (
  day date,
  views bigint,
  buy_clicks bigint,
  try_ons bigint,
  muse_suggestions bigint
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if not (public.is_admin() or p_brand_id = public.current_brand_id()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return query
  with days as (
    select generate_series(
      (p_from at time zone 'UTC')::date,
      (p_to at time zone 'UTC')::date,
      interval '1 day'
    )::date as d
  ),
  agg as (
    select
      (e.created_at at time zone 'UTC')::date as d,
      count(*) filter (where e.event_type = 'view')::bigint as views,
      count(*) filter (where e.event_type = 'buy_click')::bigint as buy_clicks,
      count(*) filter (where e.event_type = 'try_on')::bigint as try_ons,
      count(*) filter (where e.event_type = 'muse_suggested')::bigint as muse_suggestions
    from public.product_events e
    where e.brand_id = p_brand_id
      and e.created_at >= p_from
      and e.created_at <= p_to
    group by 1
  )
  select
    days.d as day,
    coalesce(agg.views, 0)::bigint as views,
    coalesce(agg.buy_clicks, 0)::bigint as buy_clicks,
    coalesce(agg.try_ons, 0)::bigint as try_ons,
    coalesce(agg.muse_suggestions, 0)::bigint as muse_suggestions
  from days
  left join agg on agg.d = days.d
  order by days.d asc;
end;
$$;

revoke all on function public.brand_product_stats(uuid, timestamptz, timestamptz) from public;
grant execute on function public.brand_product_stats(uuid, timestamptz, timestamptz) to authenticated;

revoke all on function public.brand_daily_event_series(uuid, timestamptz, timestamptz) from public;
grant execute on function public.brand_daily_event_series(uuid, timestamptz, timestamptz) to authenticated;
