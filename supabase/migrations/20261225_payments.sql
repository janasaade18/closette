-- PAY-1: customers pay in the app with Stripe Checkout, Closette keeps a
-- commission, and brands are paid what is left.
-- Apply after 20261224_product_photo_check.sql. Safe to run again.
--
-- Who writes what:
--   * Orders, payments, refunds and transfers are written only by the functions
--     below, which only the server (service_role) can call.
--   * Admins call the functions named admin_*.
--   * brand_ledger holds one row per movement of a brand's money. Rows are never
--     edited or deleted, so what a brand is owed is always the sum of its rows.

begin;

-- =============================================================================
-- 1. Tables
-- =============================================================================
create table if not exists public.payment_settings (
  id boolean primary key default true check (id),
  -- Days between "delivered" and "ready to pay".
  hold_days integer not null default 3 check (hold_days between 0 and 60),
  updated_at timestamptz not null default now()
);
insert into public.payment_settings (id) values (true) on conflict do nothing;

-- Kept apart from public.brands, which every signed-in person can read.
create table if not exists public.brand_finance (
  brand_id uuid primary key references public.brands (id) on delete cascade,
  commission_rate numeric(5, 2) not null default 10
    check (commission_rate >= 0 and commission_rate <= 90),
  stripe_account_id text unique,
  stripe_status text not null default 'not_connected'
    check (stripe_status in ('not_connected', 'details_needed', 'ready')),
  payouts_paused boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into public.brand_finance (brand_id)
select id from public.brands on conflict do nothing;

create or replace function public.brands_add_finance()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.brand_finance (brand_id) values (new.id) on conflict do nothing;
  return new;
end;
$$;

drop trigger if exists brands_add_finance on public.brands;
create trigger brands_add_finance
after insert on public.brands
for each row
execute function public.brands_add_finance();

create table if not exists public.checkouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users (id) on delete set null,
  status text not null default 'unpaid'
    check (status in ('unpaid', 'paid', 'failed', 'expired')),
  total_cents bigint not null check (total_cents > 0),
  currency text not null default 'usd',
  -- The same cart and delivery details give the same key, so tapping
  -- "Place order" twice opens the same payment.
  cart_key text not null,
  stripe_session_id text unique,
  stripe_payment_intent_id text,
  stripe_charge_id text,
  checkout_url text,
  receipt_url text,
  expires_at timestamptz not null,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists checkouts_user_created_idx
  on public.checkouts (user_id, created_at desc);
create index if not exists checkouts_unpaid_idx
  on public.checkouts (expires_at) where status = 'unpaid';

alter table public.product_orders
  -- Orders from before this file. They have no payment and no commission.
  add column if not exists payment_status text not null default 'before_payments';
alter table public.product_orders
  alter column payment_status set default 'unpaid';

alter table public.product_orders
  add column if not exists checkout_id uuid references public.checkouts (id) on delete restrict,
  add column if not exists size text,
  add column if not exists source text,
  add column if not exists commission_rate numeric(5, 2),
  add column if not exists commission_amount numeric(10, 2),
  add column if not exists brand_amount numeric(10, 2),
  add column if not exists paid_at timestamptz,
  add column if not exists delivered_at timestamptz,
  add column if not exists problem_status text,
  add column if not exists problem_note text,
  add column if not exists problem_at timestamptz,
  add column if not exists refunded_at timestamptz,
  add column if not exists refund_attempt integer not null default 0,
  add column if not exists stripe_refund_id text,
  add column if not exists refund_error text;

alter table public.product_orders
  drop constraint if exists product_orders_status_check,
  drop constraint if exists product_orders_payment_status_check,
  drop constraint if exists product_orders_source_check,
  drop constraint if exists product_orders_problem_status_check,
  drop constraint if exists product_orders_split_check;
alter table public.product_orders
  add constraint product_orders_status_check
    check (status in ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled', 'returned')),
  add constraint product_orders_payment_status_check
    check (payment_status in (
      'before_payments', 'unpaid', 'expired', 'failed',
      'paid', 'refunding', 'refund_failed', 'refunded'
    )),
  add constraint product_orders_source_check
    check (source is null or source in ('shop', 'muse', 'try_on', 'featured', 'brand_page')),
  add constraint product_orders_problem_status_check
    check (problem_status is null or problem_status in ('open', 'resolved')),
  add constraint product_orders_split_check
    check (commission_amount is null or commission_amount + brand_amount = total_amount);

create index if not exists product_orders_checkout_idx on public.product_orders (checkout_id);
create index if not exists product_orders_problem_idx
  on public.product_orders (problem_at) where problem_status = 'open';

create table if not exists public.payouts (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid references public.brands (id) on delete set null,
  brand_name text not null,
  -- The order a Stripe transfer pays for, or the returned order a deduction covers.
  order_id uuid references public.product_orders (id) on delete restrict,
  method text not null check (method in ('stripe', 'bank_transfer', 'cash', 'other', 'deducted')),
  amount_cents bigint not null check (amount_cents > 0),
  reversed_cents bigint not null default 0 check (reversed_cents between 0 and amount_cents),
  status text not null default 'paid'
    check (status in ('sending', 'paid', 'failed', 'cancelled')),
  paid_on date,
  reference text check (reference is null or char_length(reference) <= 120),
  stripe_transfer_id text unique,
  -- A new attempt gets a new Stripe idempotency key. Retrying the same attempt
  -- reuses it, so Stripe can't send the money twice.
  attempt integer not null default 1,
  last_try_at timestamptz,
  failure_reason text,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists payouts_brand_created_idx on public.payouts (brand_id, created_at desc);
-- One unfinished transfer per order.
create unique index if not exists payouts_one_open_transfer_idx
  on public.payouts (order_id)
  where method = 'stripe' and status in ('sending', 'failed');

create table if not exists public.brand_ledger (
  id bigint generated always as identity primary key,
  brand_id uuid references public.brands (id) on delete set null,
  brand_name text not null,
  order_id uuid not null references public.product_orders (id) on delete restrict,
  payout_id uuid references public.payouts (id) on delete restrict,
  kind text not null check (kind in ('sale', 'refund', 'payout', 'payout_reversal')),
  -- What this does to the amount Closette owes the brand.
  amount_cents bigint not null,
  created_at timestamptz not null default now(),
  check (case when kind in ('sale', 'payout_reversal') then amount_cents >= 0 else amount_cents <= 0 end)
);
create index if not exists brand_ledger_order_idx on public.brand_ledger (order_id);
create index if not exists brand_ledger_brand_created_idx on public.brand_ledger (brand_id, created_at);

create or replace function public.brand_ledger_keep()
returns trigger
language plpgsql
as $$
begin
  -- Deleting a brand clears brand_id. Everything else stays as written.
  if tg_op = 'UPDATE' and new.brand_id is null
     and (to_jsonb(new) - 'brand_id') = (to_jsonb(old) - 'brand_id') then
    return new;
  end if;
  raise exception 'brand_ledger_is_append_only' using errcode = '42501';
end;
$$;

drop trigger if exists brand_ledger_keep on public.brand_ledger;
create trigger brand_ledger_keep
before update or delete on public.brand_ledger
for each row
execute function public.brand_ledger_keep();

create table if not exists public.stripe_events (
  id text primary key,
  type text not null,
  handled_at timestamptz not null default now()
);

-- One row per thing worth telling a portal about, so an alert shows once and
-- only when an order is paid.
create table if not exists public.order_alerts (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.product_orders (id) on delete cascade,
  brand_id uuid references public.brands (id) on delete cascade,
  kind text not null check (kind in ('new', 'cancelled', 'returned', 'problem')),
  created_at timestamptz not null default now()
);
create index if not exists order_alerts_brand_idx on public.order_alerts (brand_id, created_at desc);

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'order_alerts'
  ) then
    alter publication supabase_realtime add table public.order_alerts;
  end if;
end;
$$;

-- =============================================================================
-- 2. Who can read what. Nobody writes to these tables from the app.
-- =============================================================================
do $$
declare
  t text;
begin
  foreach t in array array[
    'payment_settings', 'brand_finance', 'checkouts', 'payouts',
    'brand_ledger', 'stripe_events', 'order_alerts'
  ]
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
    if t <> 'stripe_events' then
      execute format('grant select on public.%I to authenticated', t);
    end if;
  end loop;
end;
$$;

drop policy if exists payment_settings_read on public.payment_settings;
create policy payment_settings_read on public.payment_settings
for select to authenticated using (true);

drop policy if exists brand_finance_read on public.brand_finance;
create policy brand_finance_read on public.brand_finance
for select to authenticated
using (brand_id = (select public.current_brand_id()) or (select public.is_admin()));

drop policy if exists checkouts_read on public.checkouts;
create policy checkouts_read on public.checkouts
for select to authenticated
using (user_id = (select auth.uid()) or (select public.is_admin()));

-- Failed transfers and their reasons are for admins.
drop policy if exists payouts_read on public.payouts;
create policy payouts_read on public.payouts
for select to authenticated
using (
  (select public.is_admin())
  or (brand_id = (select public.current_brand_id()) and status = 'paid')
);

drop policy if exists brand_ledger_read on public.brand_ledger;
create policy brand_ledger_read on public.brand_ledger
for select to authenticated
using (brand_id = (select public.current_brand_id()) or (select public.is_admin()));

drop policy if exists order_alerts_read on public.order_alerts;
create policy order_alerts_read on public.order_alerts
for select to authenticated
using (brand_id = (select public.current_brand_id()) or (select public.is_admin()));

-- Orders are created by start_checkout, not by the app.
revoke insert on public.product_orders from authenticated;
drop policy if exists product_orders_insert_own on public.product_orders;

-- Brands never see an order nobody paid for.
drop policy if exists product_orders_brand_owner_select on public.product_orders;
create policy product_orders_brand_owner_select
on public.product_orders
for select
to authenticated
using (
  brand_id = (select public.current_brand_id())
  and payment_status not in ('unpaid', 'expired', 'failed')
);

drop policy if exists product_orders_brand_owner_update on public.product_orders;
create policy product_orders_brand_owner_update
on public.product_orders
for update
to authenticated
using (
  brand_id = (select public.current_brand_id())
  and payment_status not in ('unpaid', 'expired', 'failed')
)
with check (brand_id = (select public.current_brand_id()));

alter table public.admin_audit_log
  drop constraint if exists admin_audit_log_target_type_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_target_type_check
  check (target_type in ('brand', 'product', 'user', 'application', 'order'));

-- =============================================================================
-- 3. Prices, sizes and the split
-- =============================================================================
create or replace function public.product_price_now(p public.brand_products)
returns numeric
language sql
stable
set search_path = public
as $$
  select case
    when p.sale_price is not null
      and p.sale_starts_at is not null and p.sale_ends_at is not null
      and now() between p.sale_starts_at and p.sale_ends_at
    then p.sale_price
    else p.price
  end;
$$;

-- Why this product can't be bought right now, or null when it can.
create or replace function public.product_buy_problem(p_product_id uuid, p_size text)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  item public.brand_products;
  brand_on boolean;
begin
  select * into item from public.brand_products where id = p_product_id;
  if not found then return 'unavailable'; end if;
  select is_active into brand_on from public.brands where id = item.brand_id;
  if not item.is_active or item.hidden_by_admin or item.photo_status <> 'approved'
     or not coalesce(brand_on, false) then
    return 'unavailable';
  end if;
  if item.out_of_stock then return 'out_of_stock'; end if;
  if coalesce(public.product_price_now(item), 0) <= 0 then return 'no_price'; end if;
  if cardinality(coalesce(item.sizes, '{}')) > 0 then
    if p_size is null then return 'size_needed'; end if;
    if not (p_size = any (item.sizes)) then return 'size_unavailable'; end if;
  end if;
  return null;
end;
$$;

-- The database, not the app, sets the brand, price and commission.
create or replace function public.product_orders_prepare()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  item public.brand_products;
  problem text;
begin
  new.size := nullif(btrim(new.size), '');
  problem := public.product_buy_problem(new.product_id, new.size);
  if problem is not null then
    raise exception 'product_%', problem using errcode = 'P0001';
  end if;

  select * into item from public.brand_products where id = new.product_id;
  if cardinality(coalesce(item.sizes, '{}')) = 0 then
    new.size := null;
  end if;

  new.brand_id := item.brand_id;
  new.unit_price := public.product_price_now(item);
  new.total_amount := round(new.unit_price * new.quantity, 2);

  select commission_rate into new.commission_rate
  from public.brand_finance where brand_id = item.brand_id;
  new.commission_rate := coalesce(new.commission_rate, 10);
  -- Round the commission to a cent. The brand gets the rest.
  new.commission_amount := round(new.total_amount * new.commission_rate / 100, 2);
  new.brand_amount := new.total_amount - new.commission_amount;

  new.customer_name := btrim(new.customer_name);
  new.customer_phone := btrim(new.customer_phone);
  new.customer_location := btrim(new.customer_location);
  new.customer_email := nullif(btrim(new.customer_email), '');
  return new;
end;
$$;

-- =============================================================================
-- 4. Moving an order along
-- =============================================================================
create or replace function public.product_orders_guard_update()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  steps constant text[] := array['pending', 'confirmed', 'shipped', 'delivered'];
  admin boolean;
begin
  -- A deleted account keeps its orders, but not the person's contact details.
  if old.user_id is not null and new.user_id is null then
    new.customer_name := 'Deleted account';
    new.customer_phone := '---';
    new.customer_location := '---';
    new.customer_email := null;
    new.notes := null;
    new.problem_note := null;
  end if;
  new.updated_at := now();

  if new.status is distinct from old.status then
    if new.status = 'delivered' then
      new.delivered_at := now();
    elsif new.status in ('pending', 'confirmed', 'shipped') then
      new.delivered_at := null;
    end if;
  end if;

  -- Only people using the app are limited. The server functions below and
  -- "on delete set null" run as the database owner.
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;
  admin := public.is_admin();

  if new.is_read_by_admin is distinct from old.is_read_by_admin and not admin then
    raise exception 'only_admins_mark_orders_read' using errcode = '42501';
  end if;
  if new.status is not distinct from old.status then
    return new;
  end if;

  if old.payment_status <> 'before_payments' then
    -- Cancelling or returning a paid order also refunds it, so it goes through
    -- the refund-order function.
    if new.status in ('cancelled', 'returned') then
      raise exception 'order_needs_refund' using errcode = 'P0001';
    end if;
    if old.payment_status <> 'paid' or new.status = 'pending' then
      raise exception 'order_status_not_allowed' using errcode = 'P0001';
    end if;
    if old.status = 'delivered' and exists (
      select 1 from public.payouts p
      where p.order_id = old.id and p.method = 'stripe' and p.status in ('sending', 'paid')
      union all
      select 1 from public.brand_ledger l
      where l.order_id = old.id and l.kind = 'payout'
    ) then
      raise exception 'order_already_paid_out' using errcode = 'P0001';
    end if;
  end if;

  if admin then return new; end if;

  if new.status = 'returned' then
    raise exception 'order_status_not_allowed' using errcode = 'P0001';
  elsif new.status = 'cancelled' then
    if old.status not in ('pending', 'confirmed') then
      raise exception 'order_status_not_allowed' using errcode = 'P0001';
    end if;
  elsif old.status in ('cancelled', 'returned')
    or array_position(steps, new.status) < array_position(steps, old.status) then
    raise exception 'order_status_not_allowed' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- Only for orders from before payments. Paid orders are cancelled with a refund.
create or replace function public.cancel_my_order(p_order_id uuid)
returns public.product_orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.product_orders;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated';
  end if;
  update public.product_orders
  set status = 'cancelled', is_read_by_admin = false
  where id = p_order_id
    and user_id = auth.uid()
    and status = 'pending'
    and payment_status = 'before_payments'
  returning * into v_order;
  if not found then
    raise exception 'order_cannot_be_cancelled';
  end if;
  insert into public.order_alerts (order_id, brand_id, kind)
  values (v_order.id, v_order.brand_id, 'cancelled');
  return v_order;
end;
$$;

create or replace function public.report_order_problem(p_order_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.product_orders;
begin
  if char_length(btrim(coalesce(p_note, ''))) not between 3 and 500 then
    raise exception 'problem_needs_a_note' using errcode = 'P0001';
  end if;
  update public.product_orders
  set problem_status = 'open', problem_note = btrim(p_note), problem_at = now()
  where id = p_order_id
    and user_id = auth.uid()
    and status = 'delivered'
    and payment_status = 'paid'
    and problem_status is distinct from 'open'
  returning * into v_order;
  if not found then
    raise exception 'problem_not_allowed' using errcode = 'P0001';
  end if;
  insert into public.order_alerts (order_id, brand_id, kind)
  values (v_order.id, v_order.brand_id, 'problem');
end;
$$;

-- =============================================================================
-- 5. Checkout. Called by the create-checkout and stripe-webhook functions.
-- =============================================================================
-- p_items:    [{ "product_id", "size", "quantity", "source" }]
-- p_customer: { "name", "phone", "location", "email", "notes" }
create or replace function public.start_checkout(
  p_user_id uuid,
  p_items jsonb,
  p_customer jsonb,
  p_expected_cents bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  line record;
  -- The cart with today's names and prices, one entry per product and size.
  lines jsonb;
  problems jsonb := '[]'::jsonb;
  problem text;
  total bigint := 0;
  key text;
  c public.checkouts;
  older jsonb;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 50 then
    raise exception 'cart_not_valid' using errcode = 'P0001';
  end if;

  -- One checkout at a time for each person.
  perform pg_advisory_xact_lock(hashtextextended('checkout:' || p_user_id::text, 0));

  select jsonb_agg(to_jsonb(g) order by g.name, g.size, g.product_id) into lines
  from (
    select x.product_id, nullif(btrim(x.size), '') as size, sum(x.quantity) as quantity,
           min(x.source) as source, p.name, b.name as brand, public.product_price_now(p) as unit
    from jsonb_to_recordset(p_items) as x(product_id uuid, size text, quantity integer, source text)
    left join public.brand_products p on p.id = x.product_id
    left join public.brands b on b.id = p.brand_id
    where x.quantity > 0
    group by x.product_id, nullif(btrim(x.size), ''), p.name, b.name, public.product_price_now(p)
  ) g;
  if lines is null then
    raise exception 'cart_not_valid' using errcode = 'P0001';
  end if;

  for line in
    select * from jsonb_to_recordset(lines) as l(product_id uuid, size text, quantity integer, name text, unit numeric)
  loop
    if line.quantity > 99 then
      raise exception 'cart_not_valid' using errcode = 'P0001';
    end if;
    problem := public.product_buy_problem(line.product_id, line.size);
    if problem is not null then
      problems := problems || jsonb_build_object(
        'product_id', line.product_id, 'size', line.size,
        'name', coalesce(line.name, 'An item'), 'problem', problem);
    else
      total := total + round(line.unit * line.quantity * 100)::bigint;
    end if;
  end loop;
  if jsonb_array_length(problems) > 0 then
    return jsonb_build_object('problems', problems);
  end if;
  -- The person must never be charged a total they didn't see.
  if p_expected_cents is distinct from total then
    return jsonb_build_object('price_changed', true, 'total_cents', total);
  end if;

  key := md5(lines::text || p_customer::text);
  select * into c
  from public.checkouts
  where user_id = p_user_id and status = 'unpaid' and cart_key = key and total_cents = total
    and expires_at > now() + interval '2 minutes'
    -- Without a page, only while another tap is still opening it.
    and (checkout_url is not null or created_at > now() - interval '45 seconds')
  order by created_at desc
  limit 1;

  if not found then
    insert into public.checkouts (user_id, total_cents, cart_key, expires_at)
    values (p_user_id, total, key, date_trunc('second', now()) + interval '31 minutes')
    returning * into c;

    insert into public.product_orders (
      checkout_id, user_id, product_id, size, quantity, source, unit_price, total_amount,
      customer_name, customer_phone, customer_location, customer_email, notes,
      status, payment_status
    )
    select c.id, p_user_id, l.product_id, l.size, l.quantity,
           case when l.source in ('shop', 'muse', 'try_on', 'featured', 'brand_page') then l.source end,
           0, 0,
           p_customer ->> 'name', p_customer ->> 'phone', p_customer ->> 'location',
           p_customer ->> 'email', nullif(btrim(p_customer ->> 'notes'), ''),
           'pending', 'unpaid'
    from jsonb_to_recordset(lines) as l(product_id uuid, size text, quantity integer, source text);
  end if;

  -- Older payment pages of this person, to close so only one can be paid.
  select coalesce(jsonb_agg(jsonb_build_object('checkout_id', o.id, 'session_id', o.stripe_session_id)), '[]')
  into older
  from public.checkouts o
  where o.user_id = p_user_id and o.status = 'unpaid' and o.id <> c.id;

  return jsonb_build_object(
    'checkout_id', c.id,
    'total_cents', c.total_cents,
    'expires_at', extract(epoch from c.expires_at)::bigint,
    'url', c.checkout_url,
    'older', older,
    'lines', (
      select jsonb_agg(jsonb_build_object(
        'name', left(l.name || coalesce(' (' || l.size || ')', ''), 200),
        'brand', l.brand,
        'unit_cents', round(l.unit * 100)::bigint,
        'quantity', l.quantity
      ) order by l.name, l.size)
      from jsonb_to_recordset(lines) as l(name text, brand text, size text, unit numeric, quantity integer)
    )
  );
end;
$$;

create or replace function public.save_checkout_session(p_checkout_id uuid, p_session_id text, p_url text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.checkouts
  set stripe_session_id = p_session_id, checkout_url = p_url
  where id = p_checkout_id and status = 'unpaid';
$$;

-- status: 'expired' when Stripe closed the page, 'failed' when it never opened.
create or replace function public.close_checkout(p_checkout_id uuid, p_status text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_status not in ('expired', 'failed') then
    raise exception 'status_not_valid';
  end if;
  update public.checkouts set status = p_status
  where id = p_checkout_id and status = 'unpaid';
  if found then
    update public.product_orders set payment_status = p_status, status = 'cancelled'
    where checkout_id = p_checkout_id and payment_status = 'unpaid';
  end if;
end;
$$;

-- True the first time an event is seen. It is saved with the work it causes,
-- so an event whose work failed is handled again when Stripe resends it.
create or replace function public.first_time_event(p_event_id text, p_type text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_event_id is null then return true; end if;
  insert into public.stripe_events (id, type) values (p_event_id, p_type) on conflict do nothing;
  return found;
end;
$$;

create or replace function public.mark_checkout_paid(
  p_event_id text,
  p_checkout_id uuid,
  p_session_id text,
  p_payment_intent text,
  p_charge text,
  p_receipt_url text,
  p_amount_cents bigint
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  c public.checkouts;
begin
  if not public.first_time_event(p_event_id, 'checkout.session.completed') then
    return 'already_handled';
  end if;
  select * into c from public.checkouts where id = p_checkout_id for update;
  if not found then return 'not_ours'; end if;
  if c.status = 'paid' then return 'already_paid'; end if;
  if c.total_cents <> p_amount_cents then
    raise exception 'amount_does_not_match';
  end if;

  update public.checkouts
  set status = 'paid', paid_at = now(), stripe_session_id = p_session_id,
      stripe_payment_intent_id = p_payment_intent, stripe_charge_id = p_charge,
      receipt_url = p_receipt_url
  where id = c.id;

  update public.product_orders
  set payment_status = 'paid', status = 'confirmed', paid_at = now(), is_read_by_admin = false
  where checkout_id = c.id;

  insert into public.brand_ledger (brand_id, brand_name, order_id, kind, amount_cents)
  select brand_id, coalesce(brand_name, 'Brand'), id, 'sale', round(brand_amount * 100)::bigint
  from public.product_orders where checkout_id = c.id;

  insert into public.order_alerts (order_id, brand_id, kind)
  select id, brand_id, 'new' from public.product_orders where checkout_id = c.id;
  return 'paid';
end;
$$;

-- =============================================================================
-- 6. What each brand is owed
-- =============================================================================
-- One row per paid order: where its money is and how much is still owed.
-- A negative balance means the brand was paid for an order that was refunded.
create or replace view public.order_money as
select
  o.id as order_id,
  o.brand_id,
  o.paid_at,
  o.delivered_at,
  o.checkout_id,
  case
    when o.payment_status = 'refunded' then 'refunded'
    when o.payment_status <> 'paid' then 'on_hold'
    when o.status <> 'delivered' then 'pending'
    when o.problem_status = 'open'
      or o.delivered_at > now() - make_interval(days => s.hold_days) then 'on_hold'
    else 'ready'
  end as bucket,
  coalesce(l.balance_cents, 0)::bigint as balance_cents,
  coalesce(t.sending_cents, 0)::bigint as sending_cents
from public.product_orders o
cross join public.payment_settings s
left join (
  select order_id, sum(amount_cents) as balance_cents from public.brand_ledger group by order_id
) l on l.order_id = o.id
left join (
  select order_id, sum(amount_cents) as sending_cents
  from public.payouts where method = 'stripe' and status = 'sending' group by order_id
) t on t.order_id = o.id
where o.paid_at is not null;
revoke all on public.order_money from public, anon, authenticated;

-- Both portals read their numbers from here. The period applies to sales,
-- refunds, commission and payouts. The four amounts are always as of now.
create or replace function public.finance_by_brand(
  p_brand_id uuid default null,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table (
  brand_id uuid,
  brand_name text,
  commission_rate numeric,
  stripe_status text,
  payouts_paused boolean,
  order_count bigint,
  sales_cents bigint,
  refunds_cents bigint,
  commission_cents bigint,
  pending_cents bigint,
  on_hold_cents bigint,
  ready_cents bigint,
  paid_out_cents bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if not (public.is_admin() or (p_brand_id is not null and p_brand_id = public.current_brand_id())) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return query
  select
    b.id,
    b.name,
    f.commission_rate,
    f.stripe_status,
    f.payouts_paused,
    coalesce(s.orders, 0)::bigint,
    coalesce(s.sales, 0)::bigint,
    coalesce(r.refunds, 0)::bigint,
    (coalesce(s.commission, 0) - coalesce(r.commission, 0))::bigint,
    coalesce(m.pending, 0)::bigint,
    coalesce(m.on_hold, 0)::bigint,
    coalesce(m.ready, 0)::bigint,
    coalesce(p.paid_out, 0)::bigint
  from public.brands b
  join public.brand_finance f on f.brand_id = b.id
  left join lateral (
    select count(*) as orders,
           sum(round(o.total_amount * 100)) as sales,
           sum(round(o.commission_amount * 100)) as commission
    from public.product_orders o
    where o.brand_id = b.id and o.paid_at is not null
      and (p_from is null or o.paid_at >= p_from) and (p_to is null or o.paid_at <= p_to)
  ) s on true
  left join lateral (
    select sum(round(o.total_amount * 100)) as refunds,
           sum(round(o.commission_amount * 100)) as commission
    from public.product_orders o
    where o.brand_id = b.id and o.payment_status = 'refunded'
      and (p_from is null or o.refunded_at >= p_from) and (p_to is null or o.refunded_at <= p_to)
  ) r on true
  left join lateral (
    select sum(x.balance_cents) filter (where x.bucket = 'pending') as pending,
           sum(x.balance_cents) filter (where x.bucket = 'on_hold') as on_hold,
           sum(x.balance_cents) filter (where x.bucket in ('ready', 'refunded')) as ready
    from public.order_money x where x.brand_id = b.id
  ) m on true
  left join lateral (
    select -sum(l.amount_cents) as paid_out
    from public.brand_ledger l
    where l.brand_id = b.id and l.kind in ('payout', 'payout_reversal')
      and (p_from is null or l.created_at >= p_from) and (p_to is null or l.created_at <= p_to)
  ) p on true
  where p_brand_id is null or b.id = p_brand_id
  order by coalesce(m.ready, 0) desc, b.name;
end;
$$;

create or replace function public.finance_orders(
  p_brand_id uuid default null,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table (
  order_id uuid,
  brand_id uuid,
  brand_name text,
  product_name text,
  size text,
  quantity integer,
  source text,
  paid_at timestamptz,
  delivered_at timestamptz,
  order_status text,
  payment_status text,
  problem_status text,
  total_cents bigint,
  commission_rate numeric,
  commission_cents bigint,
  brand_cents bigint,
  owed_cents bigint,
  money_status text
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if not (public.is_admin() or (p_brand_id is not null and p_brand_id = public.current_brand_id())) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
  select o.id, o.brand_id, coalesce(o.brand_name, 'Brand'), coalesce(o.product_name, 'Product'),
         o.size, o.quantity, o.source, o.paid_at, o.delivered_at, o.status, o.payment_status, o.problem_status,
         round(o.total_amount * 100)::bigint, o.commission_rate,
         round(o.commission_amount * 100)::bigint, round(o.brand_amount * 100)::bigint,
         m.balance_cents,
         case
           when m.bucket = 'refunded' and m.balance_cents < 0 then 'owes_closette'
           when m.bucket = 'refunded' then 'refunded'
           when m.balance_cents = 0 then 'paid_out'
           else m.bucket
         end
  from public.product_orders o
  join public.order_money m on m.order_id = o.id
  where (p_brand_id is null or o.brand_id = p_brand_id)
    and (p_from is null or o.paid_at >= p_from) and (p_to is null or o.paid_at <= p_to)
  order by o.paid_at desc
  limit 1000;
end;
$$;

-- What was owed at the start and end of a month, and what changed in between.
create or replace function public.brand_statement(p_brand_id uuid, p_from timestamptz, p_to timestamptz)
returns table (
  opening_cents bigint,
  sales_cents bigint,
  refunds_cents bigint,
  payouts_cents bigint,
  closing_cents bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not (public.is_admin() or p_brand_id = public.current_brand_id()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
  select
    coalesce(sum(l.amount_cents) filter (where l.created_at < p_from), 0)::bigint,
    coalesce(sum(l.amount_cents) filter (where l.created_at >= p_from and l.kind = 'sale'), 0)::bigint,
    coalesce(sum(l.amount_cents) filter (where l.created_at >= p_from and l.kind = 'refund'), 0)::bigint,
    coalesce(sum(l.amount_cents) filter (where l.created_at >= p_from
      and l.kind in ('payout', 'payout_reversal')), 0)::bigint,
    coalesce(sum(l.amount_cents), 0)::bigint
  from public.brand_ledger l
  where l.brand_id = p_brand_id and l.created_at < p_to;
end;
$$;

-- =============================================================================
-- 7. Paying brands
-- =============================================================================
-- Takes money back for orders refunded after the brand was paid, out of what
-- is ready now. Expects the brand's row to be locked.
create or replace function public.settle_brand_debts(p_brand_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  debt record;
  source record;
  missing bigint;
  part bigint;
  taken bigint;
  deduction uuid;
begin
  for debt in
    select m.order_id, -m.balance_cents as cents, coalesce(o.brand_name, 'Brand') as brand_name
    from public.order_money m join public.product_orders o on o.id = m.order_id
    where m.brand_id = p_brand_id and m.bucket = 'refunded' and m.balance_cents < 0
    order by m.paid_at
  loop
    missing := debt.cents;
    taken := 0;
    deduction := null;
    for source in
      select m.order_id, m.balance_cents - m.sending_cents as cents
      from public.order_money m
      where m.brand_id = p_brand_id and m.bucket = 'ready' and m.balance_cents - m.sending_cents > 0
      order by m.delivered_at
    loop
      exit when missing = 0;
      part := least(missing, source.cents);
      if deduction is null then
        insert into public.payouts (brand_id, brand_name, order_id, method, amount_cents, paid_on)
        values (p_brand_id, debt.brand_name, debt.order_id, 'deducted', debt.cents, current_date)
        returning id into deduction;
      end if;
      insert into public.brand_ledger (brand_id, brand_name, order_id, payout_id, kind, amount_cents)
      values (p_brand_id, debt.brand_name, source.order_id, deduction, 'payout', -part),
             (p_brand_id, debt.brand_name, debt.order_id, deduction, 'payout_reversal', part);
      missing := missing - part;
      taken := taken + part;
    end loop;
    if deduction is not null and taken <> debt.cents then
      update public.payouts set amount_cents = taken where id = deduction;
    end if;
    exit when missing > 0;
  end loop;
end;
$$;

-- Orders whose transfer should be sent to Stripe now, one row each. Each is
-- marked "sending" before the money moves, so two runs can't send the same one.
create or replace function public.claim_transfers(p_brand_id uuid default null)
returns table (
  payout_id uuid,
  attempt integer,
  -- True when an earlier run stopped halfway: look in Stripe before sending.
  check_first boolean,
  order_id uuid,
  brand_id uuid,
  destination text,
  charge_id text,
  checkout_id uuid,
  amount_cents bigint
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  f record;
begin
  for f in
    select bf.brand_id, b.name
    from public.brand_finance bf join public.brands b on b.id = bf.brand_id
    where bf.stripe_status = 'ready' and bf.stripe_account_id is not null and not bf.payouts_paused
      and (p_brand_id is null or bf.brand_id = p_brand_id)
    order by bf.brand_id
    for update of bf skip locked
  loop
    perform public.settle_brand_debts(f.brand_id);

    update public.payouts p
    set status = 'sending', attempt = p.attempt + 1, last_try_at = now(), failure_reason = null,
        amount_cents = m.balance_cents
    from public.order_money m
    where p.order_id = m.order_id and p.method = 'stripe' and p.status = 'failed'
      and m.brand_id = f.brand_id and m.bucket = 'ready' and m.balance_cents > 0;

    insert into public.payouts (brand_id, brand_name, order_id, method, amount_cents, status, last_try_at)
    select f.brand_id, f.name, m.order_id, 'stripe', m.balance_cents, 'sending', now()
    from public.order_money m
    where m.brand_id = f.brand_id and m.bucket = 'ready' and m.balance_cents > 0
      and not exists (
        select 1 from public.payouts p
        where p.order_id = m.order_id and p.method = 'stripe' and p.status in ('sending', 'failed')
      );
  end loop;

  return query
  with mine as (
    select p.id, p.last_try_at < now() as stuck
    from public.payouts p
    join public.brand_finance bf on bf.brand_id = p.brand_id
    where p.method = 'stripe' and p.status = 'sending'
      and (p_brand_id is null or p.brand_id = p_brand_id)
      -- Claimed just now, or left behind by a run that stopped.
      and (p.last_try_at = now() or p.last_try_at < now() - interval '2 minutes')
    for update of p skip locked
  ), touched as (
    update public.payouts p set last_try_at = now()
    from mine where p.id = mine.id
    returning p.*, mine.stuck
  )
  select t.id, t.attempt, t.stuck, t.order_id, t.brand_id, bf.stripe_account_id,
         c.stripe_charge_id, c.id, t.amount_cents
  from touched t
  join public.brand_finance bf on bf.brand_id = t.brand_id
  join public.product_orders o on o.id = t.order_id
  join public.checkouts c on c.id = o.checkout_id;
end;
$$;

create or replace function public.finish_transfer(p_event_id text, p_payout_id uuid, p_transfer_id text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  p public.payouts;
begin
  if not public.first_time_event(p_event_id, 'transfer.created') then return 'already_handled'; end if;
  select * into p from public.payouts where id = p_payout_id and method = 'stripe' for update;
  if not found then return 'not_ours'; end if;
  if p.status = 'paid' then return 'already_paid'; end if;
  update public.payouts
  set status = 'paid', stripe_transfer_id = p_transfer_id, paid_on = current_date, failure_reason = null
  where id = p.id;
  insert into public.brand_ledger (brand_id, brand_name, order_id, payout_id, kind, amount_cents)
  values (p.brand_id, p.brand_name, p.order_id, p.id, 'payout', -p.amount_cents);
  return 'paid';
end;
$$;

create or replace function public.fail_transfer(p_payout_id uuid, p_reason text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.payouts
  set status = 'failed', failure_reason = left(p_reason, 500)
  where id = p_payout_id and status = 'sending';
$$;

-- p_total_cents is everything reversed on this transfer so far, so the same
-- news arriving twice changes nothing.
create or replace function public.sync_reversal(p_event_id text, p_transfer_id text, p_total_cents bigint)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  p public.payouts;
  more bigint;
begin
  if not public.first_time_event(p_event_id, 'transfer.reversed') then return 'already_handled'; end if;
  select * into p from public.payouts where stripe_transfer_id = p_transfer_id for update;
  if not found then return 'not_ours'; end if;
  more := least(p_total_cents, p.amount_cents) - p.reversed_cents;
  if more <= 0 then return 'nothing_new'; end if;
  update public.payouts set reversed_cents = reversed_cents + more where id = p.id;
  insert into public.brand_ledger (brand_id, brand_name, order_id, payout_id, kind, amount_cents)
  values (p.brand_id, p.brand_name, p.order_id, p.id, 'payout_reversal', more);
  -- Reversed by hand in Stripe: hold the order, or the next run would resend it.
  update public.product_orders
  set problem_status = 'open', problem_at = now(),
      problem_note = 'The transfer for this order was reversed in Stripe.'
  where id = p.order_id and payment_status = 'paid' and problem_status is distinct from 'open';
  return 'reversed';
end;
$$;

create or replace function public.admin_record_payout(
  p_brand_id uuid,
  p_amount_cents bigint,
  p_paid_on date,
  p_method text,
  p_reference text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  name text;
  available bigint;
  left_over bigint := p_amount_cents;
  source record;
  part bigint;
  payout uuid;
begin
  if not public.is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_method is null or p_method not in ('bank_transfer', 'cash', 'other') then
    raise exception 'choose_a_method' using errcode = 'P0001';
  end if;
  if p_amount_cents is null or p_amount_cents <= 0 then
    raise exception 'enter_an_amount' using errcode = 'P0001';
  end if;
  -- One day of slack: the admin's date can be ahead of the database's.
  if p_paid_on is null or p_paid_on > current_date + 1 then
    raise exception 'date_not_valid' using errcode = 'P0001';
  end if;

  select b.name into name
  from public.brand_finance f join public.brands b on b.id = f.brand_id
  where f.brand_id = p_brand_id for update of f;
  if not found then raise exception 'brand_not_found' using errcode = 'P0001'; end if;

  perform public.settle_brand_debts(p_brand_id);
  select coalesce(sum(m.balance_cents - m.sending_cents), 0) into available
  from public.order_money m
  where m.brand_id = p_brand_id and m.bucket = 'ready' and m.balance_cents - m.sending_cents > 0;
  if p_amount_cents > available then
    raise exception 'more_than_ready' using errcode = 'P0001';
  end if;

  insert into public.payouts (brand_id, brand_name, method, amount_cents, paid_on, reference, created_by)
  values (p_brand_id, name, p_method, p_amount_cents, p_paid_on, nullif(btrim(p_reference), ''), auth.uid())
  returning id into payout;

  for source in
    select m.order_id, m.balance_cents - m.sending_cents as cents
    from public.order_money m
    where m.brand_id = p_brand_id and m.bucket = 'ready' and m.balance_cents - m.sending_cents > 0
    order by m.delivered_at
  loop
    exit when left_over = 0;
    part := least(left_over, source.cents);
    insert into public.brand_ledger (brand_id, brand_name, order_id, payout_id, kind, amount_cents)
    values (p_brand_id, name, source.order_id, payout, 'payout', -part);
    left_over := left_over - part;
  end loop;

  -- A failed Stripe transfer for an order that is now fully paid is over.
  update public.payouts p set status = 'cancelled'
  from public.order_money m
  where p.order_id = m.order_id and p.method = 'stripe' and p.status = 'failed'
    and p.brand_id = p_brand_id and m.balance_cents <= 0;

  insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
  values (auth.uid(), 'payout_recorded', 'brand', p_brand_id, jsonb_strip_nulls(jsonb_build_object(
    'name', name, 'amount', round(p_amount_cents / 100.0, 2), 'method', p_method,
    'reference', nullif(btrim(p_reference), ''))));
  return payout;
end;
$$;

-- =============================================================================
-- 8. Refunds. Called by the refund-order and stripe-webhook functions.
-- =============================================================================
-- Checks that this person may cancel or return this order, marks it, and says
-- what to ask Stripe for.
create or replace function public.begin_refund(p_actor uuid, p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  o public.product_orders;
  c public.checkouts;
  admin boolean;
  brand_owner boolean;
  next_status text;
begin
  -- Lock the brand first, in the same order as payouts do.
  perform 1 from public.brand_finance f
  join public.product_orders x on x.brand_id = f.brand_id
  where x.id = p_order_id for update of f;
  select * into o from public.product_orders where id = p_order_id for update;
  if not found then raise exception 'order_not_found' using errcode = 'P0001'; end if;

  select role = 'admin' into admin from public.users where id = p_actor;
  admin := coalesce(admin, false);
  select exists (select 1 from public.brands where id = o.brand_id and owner_user_id = p_actor)
  into brand_owner;
  -- The hourly run passes no person, and only to finish a refund already started.
  if p_actor is null and o.payment_status <> 'refunding' then
    raise exception 'order_not_found' using errcode = 'P0001';
  end if;
  if p_actor is not null and not (admin or brand_owner or o.user_id is not distinct from p_actor) then
    raise exception 'order_not_found' using errcode = 'P0001';
  end if;

  if o.payment_status = 'refunded' then
    return jsonb_build_object('done', true, 'status', o.status);
  end if;

  if o.payment_status = 'paid' then
    if o.status in ('pending', 'confirmed') then
      next_status := 'cancelled';
    elsif admin and o.status = 'shipped' then
      next_status := 'cancelled';
    elsif admin and o.status = 'delivered' then
      next_status := 'returned';
    else
      raise exception 'order_too_late_to_cancel' using errcode = 'P0001';
    end if;
    if exists (select 1 from public.payouts where order_id = o.id and method = 'stripe' and status = 'sending') then
      raise exception 'order_payout_in_progress' using errcode = 'P0001';
    end if;
    update public.payouts set status = 'cancelled'
    where order_id = o.id and method = 'stripe' and status = 'failed';
    update public.product_orders
    set status = next_status, payment_status = 'refunding', refund_attempt = refund_attempt + 1,
        refund_error = null, is_read_by_admin = false,
        problem_status = case when problem_status = 'open' then 'resolved' else problem_status end
    where id = o.id
    returning * into o;
    insert into public.order_alerts (order_id, brand_id, kind) values (o.id, o.brand_id, next_status);
    if admin then
      insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
      values (p_actor, 'order_refunded', 'order', o.id, jsonb_build_object(
        'name', o.product_name, 'amount', o.total_amount, 'status', next_status));
    end if;
  elsif o.payment_status = 'refund_failed' and admin then
    update public.product_orders
    set payment_status = 'refunding', refund_attempt = refund_attempt + 1, refund_error = null,
        stripe_refund_id = null
    where id = o.id returning * into o;
  elsif o.payment_status <> 'refunding' then
    raise exception 'order_cannot_be_refunded' using errcode = 'P0001';
  end if;

  select * into c from public.checkouts where id = o.checkout_id;
  return jsonb_build_object(
    'done', false,
    'order_id', o.id,
    'status', o.status,
    'attempt', o.refund_attempt,
    'payment_intent', c.stripe_payment_intent_id,
    -- Set when an earlier call already asked Stripe for this refund.
    'refund_id', o.stripe_refund_id,
    'amount_cents', round(o.total_amount * 100)::bigint
  );
end;
$$;

-- Returns the Stripe transfers to take back, once the customer is refunded.
create or replace function public.finish_refund(
  p_event_id text,
  p_order_id uuid,
  p_refund_id text,
  p_status text,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  o public.product_orders;
begin
  if not public.first_time_event(p_event_id, 'refund') then return '[]'::jsonb; end if;
  perform 1 from public.brand_finance f
  join public.product_orders x on x.brand_id = f.brand_id
  where x.id = p_order_id for update of f;
  select * into o from public.product_orders where id = p_order_id for update;
  if not found or o.payment_status not in ('refunding', 'refund_failed', 'refunded') then
    return '[]'::jsonb;
  end if;
  -- Late news about an earlier attempt.
  if o.stripe_refund_id is not null and p_refund_id is not null and o.stripe_refund_id <> p_refund_id then
    return '[]'::jsonb;
  end if;

  if p_status = 'succeeded' and o.payment_status <> 'refunded' then
    update public.product_orders
    set payment_status = 'refunded', refunded_at = now(), stripe_refund_id = p_refund_id, refund_error = null
    where id = o.id;
    insert into public.brand_ledger (brand_id, brand_name, order_id, kind, amount_cents)
    values (o.brand_id, coalesce(o.brand_name, 'Brand'), o.id, 'refund', -round(o.brand_amount * 100)::bigint);
  elsif p_status in ('failed', 'canceled') then
    if o.payment_status = 'refunded' then
      -- The bank sent the money back after all. Undo with a new row.
      insert into public.brand_ledger (brand_id, brand_name, order_id, kind, amount_cents)
      values (o.brand_id, coalesce(o.brand_name, 'Brand'), o.id, 'sale', round(o.brand_amount * 100)::bigint);
    end if;
    update public.product_orders
    set payment_status = 'refund_failed', refunded_at = null, stripe_refund_id = p_refund_id,
        refund_error = left(coalesce(p_reason, 'Stripe could not refund this payment.'), 500)
    where id = o.id;
  elsif p_status not in ('succeeded', 'failed', 'canceled') then
    update public.product_orders set stripe_refund_id = p_refund_id where id = o.id;
  end if;

  if p_status <> 'succeeded' then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'transfer_id', p.stripe_transfer_id,
      'reversed_cents', p.reversed_cents,
      'left_cents', p.amount_cents - p.reversed_cents))
    from public.payouts p
    where p.order_id = o.id and p.method = 'stripe' and p.status = 'paid'
      and p.amount_cents > p.reversed_cents
  ), '[]'::jsonb);
end;
$$;

-- Work an interrupted request left behind, for the hourly run to finish.
create or replace function public.unfinished_payments()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'refunds', coalesce((
      select jsonb_agg(id) from (
        select id from public.product_orders
        where payment_status = 'refunding' and updated_at < now() - interval '10 minutes'
        order by updated_at limit 20
      ) r
    ), '[]'),
    'checkouts', coalesce((
      select jsonb_agg(jsonb_build_object('checkout_id', id, 'session_id', stripe_session_id)) from (
        select id, stripe_session_id from public.checkouts
        where status = 'unpaid' and expires_at < now() - interval '10 minutes'
        order by expires_at limit 50
      ) c
    ), '[]')
  );
$$;

-- =============================================================================
-- 9. Admin actions
-- =============================================================================
create or replace function public.admin_set_commission(p_brand_id uuid, p_rate numeric)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  before numeric;
begin
  if not public.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_rate is null or p_rate < 0 or p_rate > 90 then
    raise exception 'rate_not_valid' using errcode = 'P0001';
  end if;
  select commission_rate into before from public.brand_finance where brand_id = p_brand_id for update;
  if not found then raise exception 'brand_not_found' using errcode = 'P0001'; end if;
  update public.brand_finance set commission_rate = p_rate, updated_at = now() where brand_id = p_brand_id;
  insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
  select auth.uid(), 'commission_changed', 'brand', id,
         jsonb_build_object('name', name, 'from', before, 'to', p_rate)
  from public.brands where id = p_brand_id;
end;
$$;

create or replace function public.admin_pause_payouts(p_brand_id uuid, p_paused boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  update public.brand_finance set payouts_paused = p_paused, updated_at = now() where brand_id = p_brand_id;
  if not found then raise exception 'brand_not_found' using errcode = 'P0001'; end if;
  insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
  select auth.uid(), case when p_paused then 'payouts_paused' else 'payouts_resumed' end, 'brand', id,
         jsonb_build_object('name', name)
  from public.brands where id = p_brand_id;
end;
$$;

create or replace function public.admin_set_hold_days(p_days integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_days is null or p_days not between 0 and 60 then
    raise exception 'days_not_valid' using errcode = 'P0001';
  end if;
  update public.payment_settings set hold_days = p_days, updated_at = now();
end;
$$;

-- "Release": the order was fine, so the brand is paid. To refund the customer
-- instead, the admin returns the order.
create or replace function public.admin_release_problem(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  o public.product_orders;
begin
  if not public.is_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  update public.product_orders set problem_status = 'resolved'
  where id = p_order_id and problem_status = 'open' returning * into o;
  if not found then raise exception 'problem_not_open' using errcode = 'P0001'; end if;
  insert into public.admin_audit_log (admin_id, action, target_type, target_id, details)
  values (auth.uid(), 'problem_released', 'order', o.id, jsonb_build_object('name', o.product_name));
end;
$$;

-- =============================================================================
-- 10. Linking a brand's Stripe account. Called by the stripe-connect function.
-- =============================================================================
create or replace function public.brand_for_stripe(p_user_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('brand_id', b.id, 'name', b.name, 'account_id', f.stripe_account_id,
                            'status', f.stripe_status)
  from public.brands b join public.brand_finance f on f.brand_id = b.id
  where b.owner_user_id = p_user_id and b.is_active;
$$;

create or replace function public.save_brand_stripe(p_brand_id uuid, p_account_id text, p_status text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.brand_finance
  set stripe_account_id = p_account_id, stripe_status = p_status, updated_at = now()
  where brand_id = p_brand_id;
$$;

-- =============================================================================
-- 11. Analytics: views → added to cart → orders placed → paid
-- =============================================================================
-- Old "buy_click" rows stay. Nothing writes or counts them any more.
alter table public.product_events
  drop constraint if exists product_events_event_type_check;
alter table public.product_events
  add constraint product_events_event_type_check
  check (event_type in ('view', 'buy_click', 'add_to_cart', 'try_on', 'muse_suggested'));

drop function if exists public.brand_product_stats(uuid, timestamptz, timestamptz);
create function public.brand_product_stats(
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
  cart_adds bigint,
  orders_placed bigint,
  orders_paid bigint,
  try_ons bigint,
  muse_suggestions bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if not (public.is_admin() or p_brand_id = public.current_brand_id()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
  select p.id, p.name, p.category, p.is_active, p.is_featured, p.image_path, p.image_url,
         coalesce(e.views, 0), coalesce(e.cart_adds, 0),
         coalesce(o.placed, 0), coalesce(o.paid, 0),
         coalesce(e.try_ons, 0), coalesce(e.muse, 0)
  from public.brand_products p
  left join lateral (
    select count(*) filter (where x.event_type = 'view') as views,
           count(*) filter (where x.event_type = 'add_to_cart') as cart_adds,
           count(*) filter (where x.event_type = 'try_on') as try_ons,
           count(*) filter (where x.event_type = 'muse_suggested') as muse
    from public.product_events x
    where x.product_id = p.id
      and (p_from is null or x.created_at >= p_from) and (p_to is null or x.created_at <= p_to)
  ) e on true
  left join lateral (
    select count(*) as placed, count(*) filter (where x.paid_at is not null) as paid
    from public.product_orders x
    where x.product_id = p.id and x.payment_status <> 'before_payments'
      and (p_from is null or x.created_at >= p_from) and (p_to is null or x.created_at <= p_to)
  ) o on true
  where p.brand_id = p_brand_id
  order by coalesce(o.paid, 0) desc, coalesce(e.views, 0) desc, p.name;
end;
$$;

drop function if exists public.brand_daily_event_series(uuid, timestamptz, timestamptz);
create function public.brand_daily_event_series(
  p_brand_id uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns table (
  day date,
  views bigint,
  orders_paid bigint,
  try_ons bigint,
  muse_suggestions bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if not (public.is_admin() or p_brand_id = public.current_brand_id()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
  select d.day::date,
         (select count(*) from public.product_events x where x.brand_id = p_brand_id and x.event_type = 'view'
            and (x.created_at at time zone 'UTC')::date = d.day::date),
         (select count(*) from public.product_orders x where x.brand_id = p_brand_id
            and (x.paid_at at time zone 'UTC')::date = d.day::date),
         (select count(*) from public.product_events x where x.brand_id = p_brand_id and x.event_type = 'try_on'
            and (x.created_at at time zone 'UTC')::date = d.day::date),
         (select count(*) from public.product_events x where x.brand_id = p_brand_id and x.event_type = 'muse_suggested'
            and (x.created_at at time zone 'UTC')::date = d.day::date)
  from generate_series((p_from at time zone 'UTC')::date, (p_to at time zone 'UTC')::date, interval '1 day') as d(day)
  order by 1;
end;
$$;

create or replace function public.brand_sales_by_source(
  p_brand_id uuid,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table (source text, order_count bigint, sales_cents bigint)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if not (public.is_admin() or p_brand_id = public.current_brand_id()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
  select coalesce(o.source, 'other'), count(*), sum(round(o.total_amount * 100))::bigint
  from public.product_orders o
  where o.brand_id = p_brand_id and o.payment_status = 'paid'
    and (p_from is null or o.paid_at >= p_from) and (p_to is null or o.paid_at <= p_to)
  group by 1
  order by 3 desc;
end;
$$;

-- Revenue counts paid orders only. Refunded, unpaid and older ones are left out.
create or replace function public.admin_revenue_by_brand(
  p_brand_id uuid default null,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table (
  brand_id uuid,
  brand_name text,
  order_count bigint,
  units_sold bigint,
  total_revenue numeric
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
  select b.id, b.name, count(o.id)::bigint, coalesce(sum(o.quantity), 0)::bigint,
         coalesce(sum(o.total_amount), 0)::numeric
  from public.brands b
  left join public.product_orders o
    on o.brand_id = b.id
   and o.payment_status = 'paid'
   and (p_from is null or o.paid_at >= p_from)
   and (p_to is null or o.paid_at <= p_to)
  where (p_brand_id is null or b.id = p_brand_id)
  group by b.id, b.name
  order by 5 desc, 3 desc, 2 asc;
end;
$$;

create or replace function public.brand_revenue_summary(
  p_brand_id uuid,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table (
  order_count bigint,
  units_sold bigint,
  total_revenue numeric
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
  select count(o.id)::bigint, coalesce(sum(o.quantity), 0)::bigint, coalesce(sum(o.total_amount), 0)::numeric
  from public.product_orders o
  where o.brand_id = p_brand_id
    and o.payment_status = 'paid'
    and (p_from is null or o.paid_at >= p_from)
    and (p_to is null or o.paid_at <= p_to);
end;
$$;

drop function if exists public.admin_dashboard_summary(timestamptz, timestamptz);
create function public.admin_dashboard_summary(
  p_from timestamptz,
  p_to timestamptz
)
returns table (
  total_users bigint,
  active_brands bigint,
  live_products bigint,
  orders_paid_30d bigint,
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
    (select count(*) from public.users),
    (select count(*) from public.brands where is_active),
    (
      select count(*)
      from public.brand_products p join public.brands b on b.id = p.brand_id
      where p.is_active and not p.hidden_by_admin and p.photo_status = 'approved' and b.is_active
    ),
    (select count(*) from public.product_orders where paid_at between p_from and p_to),
    (
      select count(*) from public.product_events
      where event_type = 'try_on' and created_at between p_from and p_to
    ),
    (select count(*) from public.brand_applications where status = 'pending'),
    (select count(*) from public.tryon_jobs where status = 'failed' and created_at >= today_start);
end;
$$;

drop function if exists public.admin_dashboard_daily_series(timestamptz, timestamptz);
create function public.admin_dashboard_daily_series(
  p_from timestamptz,
  p_to timestamptz
)
returns table (
  day date,
  signups bigint,
  orders_paid bigint,
  try_ons bigint
)
language plpgsql
stable
security invoker
set search_path = public
as $$
#variable_conflict use_column
begin
  if not public.is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
  select d.day::date,
         (select count(*) from public.users u where (u.created_at at time zone 'UTC')::date = d.day::date),
         (select count(*) from public.product_orders o where (o.paid_at at time zone 'UTC')::date = d.day::date),
         (select count(*) from public.product_events e
            where e.event_type = 'try_on' and (e.created_at at time zone 'UTC')::date = d.day::date)
  from generate_series((p_from at time zone 'UTC')::date, (p_to at time zone 'UTC')::date, interval '1 day') as d(day)
  order by 1;
end;
$$;

-- =============================================================================
-- 12. Who can call what
-- =============================================================================
do $$
declare
  f regprocedure;
  server_only constant text[] := array[
    'product_buy_problem', 'product_price_now', 'start_checkout', 'save_checkout_session',
    'close_checkout', 'first_time_event', 'mark_checkout_paid', 'settle_brand_debts',
    'claim_transfers', 'finish_transfer', 'fail_transfer', 'sync_reversal', 'begin_refund',
    'finish_refund', 'unfinished_payments', 'brand_for_stripe', 'save_brand_stripe'
  ];
  signed_in constant text[] := array[
    'cancel_my_order', 'report_order_problem', 'finance_by_brand', 'finance_orders',
    'brand_statement', 'admin_record_payout', 'admin_set_commission', 'admin_pause_payouts',
    'admin_set_hold_days', 'admin_release_problem', 'brand_product_stats',
    'brand_daily_event_series', 'brand_sales_by_source', 'admin_revenue_by_brand',
    'brand_revenue_summary', 'admin_dashboard_summary', 'admin_dashboard_daily_series'
  ];
begin
  for f in
    select p.oid::regprocedure from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = any (server_only || signed_in)
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  for f in
    select p.oid::regprocedure from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = any (signed_in)
  loop
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end;
$$;

commit;
