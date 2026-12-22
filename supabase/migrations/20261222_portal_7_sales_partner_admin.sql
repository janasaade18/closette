-- PORTAL-7: Sales, partner applications, admin dashboard RPCs, product moderation,
-- admin audit log, and Supabase Realtime publication for live updates.

-- =============================================================================
-- Part A: Timed sales on brand_products
-- =============================================================================
alter table public.brand_products
  add column if not exists sale_price numeric(10, 2),
  add column if not exists sale_starts_at timestamptz,
  add column if not exists sale_ends_at timestamptz;

alter table public.brand_products
  drop constraint if exists brand_products_sale_price_check;

alter table public.brand_products
  add constraint brand_products_sale_price_check
  check (
    sale_price is null
    or (sale_price > 0 and price is not null and sale_price < price)
  );

alter table public.brand_products
  drop constraint if exists brand_products_sale_dates_check;

alter table public.brand_products
  add constraint brand_products_sale_dates_check
  check (
    (sale_price is null and sale_starts_at is null and sale_ends_at is null)
    or (
      sale_price is not null
      and sale_starts_at is not null
      and sale_ends_at is not null
      and sale_ends_at > sale_starts_at
    )
  );

-- =============================================================================
-- Part D: Product moderation columns & protection trigger
-- =============================================================================
alter table public.brand_products
  add column if not exists hidden_by_admin boolean not null default false,
  add column if not exists hidden_reason text,
  add column if not exists hidden_by uuid references public.users (id) on delete set null,
  add column if not exists hidden_at timestamptz;

create index if not exists brand_products_hidden_idx
  on public.brand_products (hidden_by_admin)
  where hidden_by_admin = true;

create or replace function public.brand_products_protect_moderation()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if auth.role() = 'authenticated' and not public.is_admin() then
    if tg_op = 'INSERT' then
      new.hidden_by_admin := false;
      new.hidden_reason := null;
      new.hidden_by := null;
      new.hidden_at := null;
    elsif tg_op = 'UPDATE' then
      if new.hidden_by_admin is distinct from old.hidden_by_admin
         or new.hidden_reason is distinct from old.hidden_reason
         or new.hidden_by is distinct from old.hidden_by
         or new.hidden_at is distinct from old.hidden_at then
        raise exception 'only_admin_can_moderate' using errcode = '42501';
      end if;
    end if;
    return new;
  end if;

  -- Admin or service role moderation timestamps.
  if new.hidden_by_admin = true then
    if tg_op = 'INSERT' or old.hidden_by_admin is distinct from true then
      new.hidden_by := coalesce(new.hidden_by, auth.uid());
      new.hidden_at := coalesce(new.hidden_at, now());
    end if;
  else
    new.hidden_reason := null;
    new.hidden_by := null;
    new.hidden_at := null;
  end if;

  return new;
end;
$$;

drop trigger if exists brand_products_protect_moderation on public.brand_products;
create trigger brand_products_protect_moderation
before insert or update on public.brand_products
for each row
execute function public.brand_products_protect_moderation();

-- Ensure public product, collection, and event policies also exclude admin-hidden products.
drop policy if exists brand_products_public_select on public.brand_products;
create policy brand_products_public_select
on public.brand_products
for select
to authenticated
using (
  is_active = true
  and hidden_by_admin = false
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
  )
);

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
      and p.hidden_by_admin = false
      and b.is_active
  )
);

-- =============================================================================
-- Part B: Partner applications
-- =============================================================================
create table if not exists public.brand_applications (
  id uuid primary key default gen_random_uuid(),
  brand_name text not null check (char_length(btrim(brand_name)) between 1 and 120),
  website text check (website is null or char_length(btrim(website)) <= 500),
  contact_name text not null check (char_length(btrim(contact_name)) between 1 and 120),
  contact_email text not null check (contact_email ~* '^[^\s@]+@[^\s@]+\.[^\s@]+$'),
  product_categories text[] not null default '{}',
  message text check (message is null or char_length(message) <= 2000),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by uuid references public.users (id) on delete set null,
  reviewed_at timestamptz,
  reject_reason text,
  created_at timestamptz not null default now()
);

create unique index if not exists brand_applications_one_pending_email_idx
  on public.brand_applications (lower(contact_email))
  where status = 'pending';

create index if not exists brand_applications_status_created_idx
  on public.brand_applications (status, created_at desc);

create or replace function public.brand_applications_normalize()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  new.brand_name := btrim(new.brand_name);
  new.contact_name := btrim(new.contact_name);
  new.contact_email := lower(btrim(new.contact_email));
  if new.website is not null then
    new.website := nullif(btrim(new.website), '');
  end if;
  if new.message is not null then
    new.message := nullif(btrim(new.message), '');
  end if;

  if tg_op = 'INSERT' and not public.is_admin() then
    new.status := 'pending';
    new.reviewed_by := null;
    new.reviewed_at := null;
    new.reject_reason := null;
  end if;

  if tg_op = 'UPDATE' and old.status = 'pending' and new.status in ('approved', 'rejected') then
    new.reviewed_by := coalesce(new.reviewed_by, auth.uid());
    new.reviewed_at := coalesce(new.reviewed_at, now());
  end if;

  return new;
end;
$$;

drop trigger if exists brand_applications_normalize on public.brand_applications;
create trigger brand_applications_normalize
before insert or update on public.brand_applications
for each row
execute function public.brand_applications_normalize();

alter table public.brand_applications enable row level security;

drop policy if exists brand_applications_public_insert on public.brand_applications;
create policy brand_applications_public_insert
on public.brand_applications
for insert
to anon, authenticated
with check (status = 'pending');

drop policy if exists brand_applications_admin_select on public.brand_applications;
create policy brand_applications_admin_select
on public.brand_applications
for select
to authenticated
using ((select public.is_admin()));

drop policy if exists brand_applications_admin_update on public.brand_applications;
create policy brand_applications_admin_update
on public.brand_applications
for update
to authenticated
using ((select public.is_admin()))
with check ((select public.is_admin()));

grant insert on public.brand_applications to anon, authenticated;
grant select, update on public.brand_applications to authenticated;

-- =============================================================================
-- Part F: Immutable admin activity log + DB triggers
-- =============================================================================
create table if not exists public.admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid references public.users (id) on delete set null,
  action text not null,
  target_type text not null check (target_type in ('brand', 'product', 'user', 'application')),
  target_id uuid not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists admin_audit_log_created_idx
  on public.admin_audit_log (created_at desc);

create index if not exists admin_audit_log_admin_created_idx
  on public.admin_audit_log (admin_id, created_at desc);

create index if not exists admin_audit_log_action_created_idx
  on public.admin_audit_log (action, created_at desc);

create or replace function public.admin_audit_log_prevent_mutate()
returns trigger
language plpgsql
as $$
begin
  raise exception 'admin_audit_log_immutable' using errcode = '42501';
end;
$$;

drop trigger if exists admin_audit_log_prevent_mutate on public.admin_audit_log;
create trigger admin_audit_log_prevent_mutate
before update or delete on public.admin_audit_log
for each row
execute function public.admin_audit_log_prevent_mutate();

alter table public.admin_audit_log enable row level security;

drop policy if exists admin_audit_log_admin_select on public.admin_audit_log;
create policy admin_audit_log_admin_select
on public.admin_audit_log
for select
to authenticated
using ((select public.is_admin()));

-- Append-only: no insert/update/delete grants to authenticated users.
-- Triggers (security definer) and Edge Functions (service_role) write rows.
grant select on public.admin_audit_log to authenticated;

-- Trigger 1: Brand created
create or replace function public.audit_brand_created()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid;
begin
  actor := coalesce(auth.uid(), new.created_by);
  if actor is not null then
    insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
    values (
      actor,
      'brand_created',
      'brand',
      new.id,
      jsonb_build_object('name', new.name, 'owner_user_id', new.owner_user_id)
    );
  end if;
  return new;
end;
$$;

drop trigger if exists audit_brand_created on public.brands;
create trigger audit_brand_created
after insert on public.brands
for each row
execute function public.audit_brand_created();

-- Trigger 2: Partner application approved / rejected
create or replace function public.audit_application_review()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid;
begin
  if old.status = 'pending' and new.status in ('approved', 'rejected') then
    actor := coalesce(auth.uid(), new.reviewed_by);
    insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
    values (
      actor,
      case when new.status = 'approved' then 'application_approved' else 'application_rejected' end,
      'application',
      new.id,
      jsonb_strip_nulls(jsonb_build_object(
        'brand_name', new.brand_name,
        'contact_email', new.contact_email,
        'reject_reason', new.reject_reason
      ))
    );
  end if;
  return new;
end;
$$;

drop trigger if exists audit_application_review on public.brand_applications;
create trigger audit_application_review
after update on public.brand_applications
for each row
execute function public.audit_application_review();

-- Trigger 3: Product hidden, unhidden, or unfeatured by admin
create or replace function public.audit_product_moderation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid;
begin
  if old.hidden_by_admin is distinct from new.hidden_by_admin then
    actor := coalesce(auth.uid(), new.hidden_by, old.hidden_by);
    insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
    values (
      actor,
      case when new.hidden_by_admin then 'product_hidden' else 'product_unhidden' end,
      'product',
      new.id,
      jsonb_strip_nulls(jsonb_build_object(
        'name', new.name,
        'brand_id', new.brand_id,
        'reason', new.hidden_reason
      ))
    );
  end if;

  if old.is_featured = true and new.is_featured = false and public.is_admin() then
    insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
    values (
      auth.uid(),
      'product_unfeatured',
      'product',
      new.id,
      jsonb_build_object('name', new.name, 'brand_id', new.brand_id)
    );
  end if;

  return new;
end;
$$;

drop trigger if exists audit_product_moderation on public.brand_products;
create trigger audit_product_moderation
after update on public.brand_products
for each row
execute function public.audit_product_moderation();

-- Trigger 4: User deleted
create or replace function public.audit_user_deleted()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null and public.is_admin() then
    insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
    values (
      auth.uid(),
      'user_deleted',
      'user',
      old.id,
      jsonb_strip_nulls(jsonb_build_object(
        'email', old.email,
        'display_name', old.display_name
      ))
    );
  end if;
  return old;
end;
$$;

drop trigger if exists audit_user_deleted on public.users;
create trigger audit_user_deleted
after delete on public.users
for each row
execute function public.audit_user_deleted();

-- =============================================================================
-- Part C: Admin Dashboard RPCs & tryon_jobs admin select policy
-- =============================================================================
drop policy if exists tryon_jobs_admin_select on public.tryon_jobs;
create policy tryon_jobs_admin_select
on public.tryon_jobs
for select
to authenticated
using ((select public.is_admin()));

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

create or replace function public.admin_dashboard_daily_series(
  p_from timestamptz,
  p_to timestamptz
)
returns table (
  day date,
  signups bigint,
  buy_clicks bigint,
  try_ons bigint
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if not public.is_admin() then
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
  signup_agg as (
    select
      (u.created_at at time zone 'UTC')::date as d,
      count(*)::bigint as signups
    from public.users u
    where u.created_at >= p_from
      and u.created_at <= p_to
    group by 1
  ),
  event_agg as (
    select
      (e.created_at at time zone 'UTC')::date as d,
      count(*) filter (where e.event_type = 'buy_click')::bigint as buy_clicks,
      count(*) filter (where e.event_type = 'try_on')::bigint as try_ons
    from public.product_events e
    where e.created_at >= p_from
      and e.created_at <= p_to
    group by 1
  )
  select
    days.d as day,
    coalesce(signup_agg.signups, 0)::bigint as signups,
    coalesce(event_agg.buy_clicks, 0)::bigint as buy_clicks,
    coalesce(event_agg.try_ons, 0)::bigint as try_ons
  from days
  left join signup_agg on signup_agg.d = days.d
  left join event_agg on event_agg.d = days.d
  order by days.d asc;
end;
$$;

revoke all on function public.admin_dashboard_summary(timestamptz, timestamptz) from public;
grant execute on function public.admin_dashboard_summary(timestamptz, timestamptz) to authenticated;

revoke all on function public.admin_dashboard_daily_series(timestamptz, timestamptz) from public;
grant execute on function public.admin_dashboard_daily_series(timestamptz, timestamptz) to authenticated;

-- =============================================================================
-- Live Updates: add portal tables to supabase_realtime publication
-- =============================================================================
do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'brand_products',
    'brands',
    'brand_applications',
    'brand_collections',
    'brand_collection_products',
    'product_events',
    'admin_audit_log',
    'tryon_jobs'
  ]
  loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I', tbl);
    end if;
  end loop;
end;
$$;
