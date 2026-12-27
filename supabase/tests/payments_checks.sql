-- Run after 20261225_payments.sql and 20261229_report_missing_orders.sql. Creates its own people, brands and products,
-- walks orders from checkout to payout and refund, then rolls everything back.

begin;

create schema pay_check;

create function pay_check.act_as(person uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', person::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', person, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end $$;

create function pay_check.as_owner() returns void language plpgsql as $$
begin
  perform set_config('role', 'none', true);
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', '', true);
  perform set_config('request.jwt.claims', '', true);
end $$;

create function pay_check.must_fail(label text, command text, message text default null)
returns void language plpgsql as $$
begin
  begin
    execute command;
  exception when others then
    if message is not null and position(message in sqlerrm) = 0 then
      raise exception '% failed with "%" instead of "%"', label, sqlerrm, message;
    end if;
    return;
  end;
  raise exception 'ALLOWED BUT SHOULD NOT BE: %', label;
end $$;

create function pay_check.same(label text, got anyelement, want anyelement) returns void language plpgsql as $$
begin
  if got is distinct from want then
    raise exception '%: got %, expected %', label, got, want;
  end if;
end $$;

-- The four amounts of a brand, and the rule that must always hold:
-- sales − refunds = commission + pending + on hold + ready + paid out.
create function pay_check.money(label text, brand uuid, pending bigint, on_hold bigint, ready bigint, paid_out bigint)
returns void language plpgsql as $$
declare
  f record;
  me text := current_setting('request.jwt.claim.sub', true);
begin
  perform pay_check.act_as('00000000-0000-4000-8000-00000000a004');
  select * into f from public.finance_by_brand(brand);
  perform pay_check.as_owner();
  if (f.pending_cents, f.on_hold_cents, f.ready_cents, f.paid_out_cents) is distinct from (pending, on_hold, ready, paid_out) then
    raise exception '%: pending % on hold % ready % paid out %, expected % % % %', label,
      f.pending_cents, f.on_hold_cents, f.ready_cents, f.paid_out_cents, pending, on_hold, ready, paid_out;
  end if;
  if f.sales_cents - f.refunds_cents <>
     f.commission_cents + f.pending_cents + f.on_hold_cents + f.ready_cents + f.paid_out_cents then
    raise exception '%: the totals do not add up: %', label, f;
  end if;
  if me <> '' then perform pay_check.act_as(me::uuid); end if;
end $$;

-- What create-checkout and the webhook do, without Stripe.
create function pay_check.buy(person uuid, items jsonb, cents bigint, tag text) returns uuid language plpgsql as $$
declare
  r jsonb;
begin
  r := public.start_checkout(person, items,
    '{"name":"Sam","phone":"70123456","location":"Beirut","email":"sam@example.com","notes":""}', cents);
  if r ? 'problems' or r ? 'price_changed' then raise exception 'could not buy: %', r; end if;
  perform public.mark_checkout_paid('evt_' || tag, (r ->> 'checkout_id')::uuid, 'cs_' || tag, 'pi_' || tag,
    'ch_' || tag, 'https://receipt.example/' || tag, cents);
  return (r ->> 'checkout_id')::uuid;
end $$;

grant usage on schema pay_check to authenticated;

do $$
declare
  shopper constant uuid := '00000000-0000-4000-8000-00000000a001';
  other   constant uuid := '00000000-0000-4000-8000-00000000a002';
  seller  constant uuid := '00000000-0000-4000-8000-00000000a003';
  boss    constant uuid := '00000000-0000-4000-8000-00000000a004';
  rival   constant uuid := '00000000-0000-4000-8000-00000000a005';
  customer constant jsonb := '{"name":"Sam","phone":"70123456","location":"Beirut","email":"sam@example.com","notes":""}';
  shop uuid; shop2 uuid; shirt uuid; boots uuid; hat uuid;
  r jsonb; r2 jsonb; c uuid; o uuid; o2 uuid; o3 uuid; row record; n integer; t text; p record;
begin
  insert into auth.users (id, email)
  select x, 'pay-check-' || right(x::text, 1) || '@example.com' from unnest(array[shopper, other, seller, boss, rival]) x;
  insert into public.users (id, email)
  select x, 'pay-check-' || right(x::text, 1) || '@example.com' from unnest(array[shopper, other, seller, boss, rival]) x
  on conflict (id) do nothing;
  update public.users set role = 'admin' where id = boss;
  update public.payment_settings set hold_days = 3;
  insert into public.brands (name, owner_user_id) values ('Pay check', seller) returning id into shop;
  insert into public.brands (name, owner_user_id) values ('Pay check rival', rival) returning id into shop2;
  insert into public.brand_products (brand_id, name, price, sizes) values (shop, 'Shirt', 50, '{S,M}') returning id into shirt;
  insert into public.brand_products (brand_id, name, price, sizes) values (shop2, 'Boots', 33.33, '{38}') returning id into boots;
  insert into public.brand_products (brand_id, name, price) values (shop, 'Hat', 20) returning id into hat;
  update public.brand_products set photo_status = 'approved' where id in (shirt, boots, hat);

  -- ---------------------------------------------------------------- checkout
  r := public.start_checkout(shopper, jsonb_build_array(jsonb_build_object('product_id', shirt, 'quantity', 1)), customer, 5000);
  perform pay_check.same('no size', r #>> '{problems,0,problem}', 'size_needed');
  r := public.start_checkout(shopper, jsonb_build_array(jsonb_build_object('product_id', shirt, 'size', 'XL', 'quantity', 1)), customer, 5000);
  perform pay_check.same('size gone', r #>> '{problems,0,problem}', 'size_unavailable');

  update public.brand_products set photo_status = 'rejected' where id = hat;
  r := public.start_checkout(shopper, jsonb_build_array(
    jsonb_build_object('product_id', shirt, 'size', 'S', 'quantity', 1),
    jsonb_build_object('product_id', hat, 'quantity', 1)), customer, 7000);
  perform pay_check.same('rejected item named', r #>> '{problems,0,name}', 'Hat');
  perform pay_check.same('rejected item problem', r #>> '{problems,0,problem}', 'unavailable');
  update public.brand_products set photo_status = 'approved' where id = hat;
  update public.brand_products set out_of_stock = true where id = hat;
  r := public.start_checkout(shopper, jsonb_build_array(jsonb_build_object('product_id', hat, 'quantity', 1)), customer, 2000);
  perform pay_check.same('out of stock', r #>> '{problems,0,problem}', 'out_of_stock');
  update public.brand_products set out_of_stock = false where id = hat;
  update public.brands set is_active = false where id = shop;
  r := public.start_checkout(shopper, jsonb_build_array(jsonb_build_object('product_id', hat, 'quantity', 1)), customer, 2000);
  perform pay_check.same('brand switched off', r #>> '{problems,0,problem}', 'unavailable');
  update public.brands set is_active = true where id = shop;
  select count(*) into n from public.product_orders where user_id = shopper;
  perform pay_check.same('nothing was ordered', n, 0);

  r := public.start_checkout(shopper, jsonb_build_array(jsonb_build_object('product_id', shirt, 'size', 'S', 'quantity', 1)), customer, 4000);
  perform pay_check.same('old price', r, jsonb_build_object('price_changed', true, 'total_cents', 5000));

  r := public.start_checkout(shopper, jsonb_build_array(
    jsonb_build_object('product_id', shirt, 'size', 'S', 'quantity', 1, 'source', 'muse')), customer, 5000);
  perform public.save_checkout_session((r ->> 'checkout_id')::uuid, 'cs_1', 'https://pay.example/1');
  r2 := public.start_checkout(shopper, jsonb_build_array(
    jsonb_build_object('product_id', shirt, 'size', 'S', 'quantity', 1, 'source', 'muse')), customer, 5000);
  perform pay_check.same('second tap, same payment', r2 ->> 'checkout_id', r ->> 'checkout_id');
  perform pay_check.same('second tap, same page', r2 ->> 'url', 'https://pay.example/1');
  c := (r ->> 'checkout_id')::uuid;
  r2 := public.start_checkout(shopper, jsonb_build_array(jsonb_build_object('product_id', hat, 'quantity', 1)), customer, 2000);
  perform pay_check.same('the other page is closed', r2 #>> '{older,0,session_id}', 'cs_1');
  perform public.close_checkout((r2 ->> 'checkout_id')::uuid, 'failed');

  select * into row from public.product_orders where checkout_id = c;
  o := row.id;
  perform pay_check.same('split', (row.total_amount, row.commission_amount, row.brand_amount)::text, '(50.00,5.00,45.00)');
  perform pay_check.same('where it came from', row.source, 'muse');

  -- Unpaid orders are nobody else's business.
  perform pay_check.act_as(seller);
  select count(*) into n from public.product_orders;
  perform pay_check.same('brand sees unpaid', n, 0);
  update public.product_orders set status = 'confirmed' where id = o;
  get diagnostics n = row_count;
  perform pay_check.same('brand moves unpaid', n, 0);
  perform pay_check.act_as(boss);
  perform pay_check.must_fail('admin ships unpaid', format($q$update public.product_orders set status = 'shipped' where id = %L$q$, o));
  perform pay_check.act_as(shopper);
  perform pay_check.must_fail('shopper creates an order', format(
    $q$insert into public.product_orders (product_id, unit_price, total_amount, customer_name, customer_phone, customer_location)
       values (%L, 0, 0, 'Sam', '70123456', 'Beirut')$q$, hat), 'permission denied');
  perform pay_check.must_fail('shopper calls the server''s function', format(
    $q$select public.mark_checkout_paid('evt_x', %L, 'cs', 'pi', 'ch', null, 5000)$q$, c), 'permission denied');
  perform pay_check.must_fail('shopper marks a checkout paid', format($q$update public.checkouts set status = 'paid' where id = %L$q$, c), 'permission denied');
  perform pay_check.must_fail('shopper reads everyone''s money', 'select * from public.order_money', 'permission denied');
  perform pay_check.must_fail('shopper reads finance', 'select * from public.finance_by_brand()', 'forbidden');
  perform pay_check.as_owner();
  perform pay_check.money('before paying', shop, 0, 0, 0, 0);

  -- ------------------------------------------------------------------ paying
  perform pay_check.must_fail('wrong amount', format($q$select public.mark_checkout_paid('evt_w', %L, 'cs_1', 'pi_1', 'ch_1', null, 1)$q$, c), 'amount_does_not_match');
  perform pay_check.same('paid', public.mark_checkout_paid('evt_1', c, 'cs_1', 'pi_1', 'ch_1', 'https://r', 5000), 'paid');
  perform pay_check.same('same event again', public.mark_checkout_paid('evt_1', c, 'cs_1', 'pi_1', 'ch_1', 'https://r', 5000), 'already_handled');
  perform pay_check.same('second event', public.mark_checkout_paid('evt_1b', c, 'cs_1', 'pi_1', 'ch_1', 'https://r', 5000), 'already_paid');
  select count(*) into n from public.order_alerts where order_id = o;
  perform pay_check.same('one alert', n, 1);
  perform public.close_checkout(c, 'expired');
  select status || ' ' || payment_status into t from public.product_orders where id = o;
  perform pay_check.same('late expiry changes nothing', t, 'confirmed paid');
  perform pay_check.money('test 1: $50 order', shop, 4500, 0, 0, 0);

  -- Paid just after it expired: the payment wins.
  r := public.start_checkout(other, jsonb_build_array(jsonb_build_object('product_id', hat, 'quantity', 1)), customer, 2000);
  perform public.close_checkout((r ->> 'checkout_id')::uuid, 'expired');
  perform public.mark_checkout_paid('evt_late', (r ->> 'checkout_id')::uuid, 'cs_late', 'pi_late', 'ch_late', null, 2000);
  select id into o2 from public.product_orders where checkout_id = (r ->> 'checkout_id')::uuid and status = 'confirmed' and payment_status = 'paid';
  if o2 is null then raise exception 'a late payment was lost'; end if;
  perform pay_check.money('late payment', shop, 4500 + 1800, 0, 0, 0);
  perform public.begin_refund(other, o2);
  perform public.finish_refund(null, o2, 're_late', 'succeeded', null);
  perform pay_check.money('late payment refunded', shop, 4500, 0, 0, 0);

  -- ------------------------------------------------- two brands, two sizes
  c := pay_check.buy(shopper, jsonb_build_array(
    jsonb_build_object('product_id', shirt, 'size', 'S', 'quantity', 1),
    jsonb_build_object('product_id', shirt, 'size', 'M', 'quantity', 2),
    jsonb_build_object('product_id', boots, 'size', '38', 'quantity', 1)), 5000 + 10000 + 3333, 'mix');
  select string_agg(product_name || ' ' || size || ' ' || quantity || ' ' || brand_amount, ', ' order by product_name, size)
  into t from public.product_orders where checkout_id = c;
  perform pay_check.same('test 5 and 17', t, 'Boots 38 1 30.00, Shirt M 2 90.00, Shirt S 1 45.00');
  perform pay_check.act_as(rival);
  select count(*) into n from public.product_orders;
  perform pay_check.same('rival sees its own order only', n, 1);
  select count(*) into n from public.brand_ledger;
  perform pay_check.same('rival sees its own ledger only', n, 1);
  select count(*) into n from public.brand_finance;
  perform pay_check.same('rival sees its own rate only', n, 1);
  perform pay_check.must_fail('rival opens the other brand''s finance', format('select * from public.finance_by_brand(%L)', shop), 'forbidden');
  perform pay_check.must_fail('rival opens its orders', format('select * from public.finance_orders(%L)', shop), 'forbidden');
  perform pay_check.must_fail('rival opens its statement', format('select * from public.brand_statement(%L, now(), now())', shop), 'forbidden');
  perform pay_check.must_fail('brand changes its own rate', format('select public.admin_set_commission(%L, 1)', shop2), 'forbidden');
  perform pay_check.must_fail('brand edits its own rate', 'update public.brand_finance set commission_rate = 1', 'permission denied');
  perform pay_check.must_fail('brand records its own payout', format($q$select public.admin_record_payout(%L, 100, current_date, 'cash', null)$q$, shop2), 'forbidden');
  perform pay_check.as_owner();
  perform pay_check.money('rival', shop2, 3000, 0, 0, 0);

  -- --------------------------------------------------------- moving along
  perform pay_check.act_as(seller);
  perform pay_check.must_fail('test 14: brand edits a total', format('update public.product_orders set total_amount = 999 where id = %L', o), 'permission denied');
  perform pay_check.must_fail('brand edits its share', format('update public.product_orders set brand_amount = 999 where id = %L', o), 'permission denied');
  perform pay_check.must_fail('brand marks it refunded', format($q$update public.product_orders set payment_status = 'refunded' where id = %L$q$, o), 'permission denied');
  perform pay_check.must_fail('brand cancels without a refund', format($q$update public.product_orders set status = 'cancelled' where id = %L$q$, o), 'order_needs_refund');
  update public.product_orders set status = 'shipped' where id = o;
  perform pay_check.must_fail('brand goes back', format($q$update public.product_orders set status = 'confirmed' where id = %L$q$, o), 'order_status_not_allowed');
  perform pay_check.as_owner();
  perform pay_check.must_fail('shopper cancels after shipping', format('select public.begin_refund(%L, %L)', shopper, o), 'order_too_late_to_cancel');
  perform pay_check.must_fail('nobody cancels', format('select public.begin_refund(null, %L)', o), 'order_not_found');
  perform pay_check.must_fail('a stranger cancels', format('select public.begin_refund(%L, %L)', other, o), 'order_not_found');
  perform pay_check.must_fail('another brand cancels', format('select public.begin_refund(%L, %L)', rival, o), 'order_not_found');
  -- It never arrived: the shopper can say so before it is marked delivered.
  perform pay_check.act_as(other);
  perform pay_check.must_fail('someone else says it never arrived', format($q$select public.report_order_problem(%L, 'Never arrived')$q$, o), 'problem_not_allowed');
  perform pay_check.act_as(shopper);
  perform public.report_order_problem(o, 'Never arrived');
  perform pay_check.act_as(boss);
  perform public.admin_release_problem(o);
  perform pay_check.act_as(seller);
  update public.product_orders set status = 'delivered' where id = o;
  perform pay_check.as_owner();
  -- 45 on hold; the mixed cart's 135 is still pending.
  perform pay_check.money('delivered', shop, 13500, 4500, 0, 0);

  -- Test 12: a problem keeps it on hold.
  perform pay_check.act_as(other);
  perform pay_check.must_fail('someone else reports it', format($q$select public.report_order_problem(%L, 'torn')$q$, o), 'problem_not_allowed');
  perform pay_check.act_as(shopper);
  perform public.report_order_problem(o, 'The sleeve is torn');
  perform pay_check.as_owner();
  update public.product_orders set delivered_at = now() - interval '4 days' where id = o;
  update public.brand_finance set stripe_account_id = 'acct_1', stripe_status = 'ready' where brand_id = shop;
  perform pay_check.money('problem', shop, 13500, 4500, 0, 0);
  select count(*) into n from public.claim_transfers();
  perform pay_check.same('no transfer while there is a problem', n, 0);
  perform pay_check.act_as(boss);
  perform public.admin_release_problem(o);
  perform pay_check.as_owner();
  perform pay_check.money('released', shop, 13500, 0, 4500, 0);

  -- ----------------------------------------------------------- transfers
  perform pay_check.act_as(boss);
  perform public.admin_pause_payouts(shop, true);
  perform pay_check.as_owner();
  select count(*) into n from public.claim_transfers();
  perform pay_check.same('no transfer while paused', n, 0);
  perform pay_check.act_as(boss);
  perform public.admin_pause_payouts(shop, false);
  perform pay_check.as_owner();

  select * into p from public.claim_transfers();
  perform pay_check.same('the transfer', (p.destination, p.charge_id, p.amount_cents, p.check_first)::text, '(acct_1,ch_1,4500,f)');
  perform pay_check.must_fail('refund while money is moving', format('select public.begin_refund(%L, %L)', boss, o), 'order_payout_in_progress');
  perform public.fail_transfer(p.payout_id, 'Not enough money');
  perform pay_check.money('failed transfer stays ready', shop, 13500, 0, 4500, 0);
  perform pay_check.act_as(seller);
  select count(*) into n from public.payouts;
  perform pay_check.same('brand sees a failed transfer', n, 0);
  perform pay_check.as_owner();
  select * into p from public.claim_transfers(shop);
  perform pay_check.same('retry is a new attempt', p.attempt, 2);
  perform pay_check.same('sent', public.finish_transfer(null, p.payout_id, 'tr_1'), 'paid');
  perform pay_check.same('the webhook says so too', public.finish_transfer('evt_tr', p.payout_id, 'tr_1'), 'already_paid');
  perform pay_check.money('test 8: paid out', shop, 13500, 0, 0, 4500);
  select count(*) into n from public.claim_transfers();
  perform pay_check.same('nothing is sent twice', n, 0);
  perform pay_check.act_as(boss);
  perform pay_check.must_fail('undo delivery after paying', format($q$update public.product_orders set status = 'shipped' where id = %L$q$, o), 'order_already_paid_out');
  perform pay_check.as_owner();

  -- Test 11: returned after the payout, and the money comes back.
  r := public.begin_refund(boss, o);
  perform pay_check.same('returned', r ->> 'status', 'returned');
  r := public.finish_refund(null, o, 're_1', 'succeeded', null);
  perform pay_check.same('take back', r, '[{"left_cents": 4500, "transfer_id": "tr_1", "reversed_cents": 0}]');
  perform pay_check.money('refunded, not taken back yet', shop, 13500, 0, -4500, 4500);
  perform pay_check.same('taken back', public.sync_reversal(null, 'tr_1', 4500), 'reversed');
  perform pay_check.same('the webhook says so too', public.sync_reversal('evt_rev', 'tr_1', 4500), 'nothing_new');
  perform pay_check.money('test 11', shop, 13500, 0, 0, 0);
  perform pay_check.same('refund repeated', public.begin_refund(boss, o) ->> 'done', 'true');

  -- ------------------------------------- not enough left: deduct it later
  select id into o  from public.product_orders where checkout_id = c and size = 'S';
  select id into o2 from public.product_orders where checkout_id = c and size = 'M';
  update public.product_orders set status = 'delivered' where id = o;
  update public.product_orders set delivered_at = now() - interval '4 days' where id = o;
  select * into p from public.claim_transfers();
  perform public.finish_transfer(null, p.payout_id, 'tr_2');
  perform pay_check.money('S is paid out', shop, 9000, 0, 0, 4500);
  perform public.begin_refund(boss, o);
  perform public.finish_refund(null, o, 're_2', 'succeeded', null);
  perform pay_check.money('brand owes Closette 45', shop, 9000, 0, -4500, 4500);
  update public.product_orders set status = 'delivered' where id = o2;
  update public.product_orders set delivered_at = now() - interval '4 days' where id = o2;
  select * into p from public.claim_transfers();
  perform pay_check.same('90 minus the 45 owed', p.amount_cents, 4500::bigint);
  perform public.finish_transfer(null, p.payout_id, 'tr_3');
  perform pay_check.money('settled', shop, 0, 0, 0, 9000);

  -- ------------------------------------------------ paying by hand, test 9
  update public.brand_finance set stripe_status = 'not_connected', stripe_account_id = null where brand_id = shop;
  c := pay_check.buy(shopper, jsonb_build_array(
    jsonb_build_object('product_id', shirt, 'size', 'S', 'quantity', 1),
    jsonb_build_object('product_id', hat, 'quantity', 1)), 7000, 'hand');
  update public.product_orders set status = 'delivered' where checkout_id = c;
  update public.payment_settings set hold_days = 0;
  perform pay_check.money('ready at once with no hold', shop, 0, 0, 6300, 9000);
  select count(*) into n from public.claim_transfers();
  perform pay_check.same('no Stripe, no transfer', n, 0);
  perform pay_check.act_as(boss);
  perform pay_check.must_fail('more than what is ready', format($q$select public.admin_record_payout(%L, 6301, current_date, 'cash', null)$q$, shop), 'more_than_ready');
  perform public.admin_record_payout(shop, 5000, current_date, 'bank_transfer', 'ref 1');
  perform pay_check.money('part paid', shop, 0, 0, 1300, 14000);
  perform public.admin_record_payout(shop, 1300, current_date, 'cash', null);
  perform pay_check.money('test 9', shop, 0, 0, 0, 15300);
  perform pay_check.must_fail('nothing left', format($q$select public.admin_record_payout(%L, 1, current_date, 'cash', null)$q$, shop), 'more_than_ready');
  perform pay_check.as_owner();

  -- ------------------------------------------- cancel and rate, tests 10, 13
  c := pay_check.buy(shopper, jsonb_build_array(
    jsonb_build_object('product_id', shirt, 'size', 'S', 'quantity', 1),
    jsonb_build_object('product_id', shirt, 'size', 'M', 'quantity', 1)), 10000, 'cancel');
  select id into o  from public.product_orders where checkout_id = c and size = 'S';
  select id into o2 from public.product_orders where checkout_id = c and size = 'M';
  r := public.begin_refund(shopper, o);
  perform pay_check.same('refund that order only', (r ->> 'amount_cents')::bigint, 5000::bigint);
  r2 := public.begin_refund(shopper, o);
  perform pay_check.same('cancel tapped twice', r2 ->> 'attempt', r ->> 'attempt');
  perform pay_check.money('refund on its way', shop, 4500, 4500, 0, 15300);
  -- The bank refuses, then an admin tries again.
  perform public.finish_refund('evt_rf', o, 're_3', 'failed', 'Card closed');
  perform pay_check.must_fail('shopper retries a failed refund', format('select public.begin_refund(%L, %L)', shopper, o), 'order_cannot_be_refunded');
  r := public.begin_refund(boss, o);
  perform pay_check.same('new attempt', r ->> 'attempt', '2');
  perform public.finish_refund(null, o, 're_4', 'succeeded', null);
  perform public.finish_refund('evt_old', o, 're_3', 'failed', 'late news');
  perform pay_check.money('test 10', shop, 4500, 0, 0, 15300);
  select status || ' ' || payment_status into t from public.product_orders where id = o2;
  perform pay_check.same('the other order is untouched', t, 'confirmed paid');

  -- A refund that bounces after it succeeded.
  r := public.begin_refund(seller, o2);
  perform public.finish_refund(null, o2, 're_5', 'succeeded', null);
  perform public.finish_refund('evt_bounce', o2, 're_5', 'failed', 'Returned by the bank');
  perform pay_check.money('bounced refund', shop, 0, 4500, 0, 15300);
  perform public.begin_refund(boss, o2);
  perform public.finish_refund(null, o2, 're_6', 'succeeded', null);
  perform pay_check.money('refunded in the end', shop, 0, 0, 0, 15300);

  perform pay_check.act_as(boss);
  perform public.admin_set_commission(shop, 15);
  perform pay_check.as_owner();
  c := pay_check.buy(shopper, jsonb_build_array(jsonb_build_object('product_id', shirt, 'size', 'S', 'quantity', 1)), 5000, 'rate');
  select id, brand_amount into row from public.product_orders where checkout_id = c;
  perform pay_check.same('new rate', row.brand_amount, 42.50);
  select count(*) into n from public.product_orders where brand_id = shop and commission_rate = 10 and paid_at is not null;
  perform pay_check.same('test 13: old orders keep 10%', n, 8);
  -- Test 16: rejecting the product later changes nothing.
  update public.brand_products set photo_status = 'rejected' where id = shirt;
  perform pay_check.money('test 16', shop, 4250, 0, 0, 15300);

  -- ----------------------------------------------- analytics and statement
  perform pay_check.act_as(seller);
  select orders_placed || ' placed, ' || orders_paid || ' paid' into t from public.brand_product_stats(shop) where product_id = hat;
  perform pay_check.same('funnel', t, '3 placed, 2 paid');
  select total_revenue::text into t from public.brand_revenue_summary(shop);
  -- M x2 (100), S and hat (70), rate (50); refunded ones are out.
  perform pay_check.same('revenue is paid orders only', t, '220.00');
  select closing_cents into n from public.brand_statement(shop, now() - interval '1 day', now() + interval '1 day');
  perform pay_check.same('statement closes at what is owed', n, 4250);
  perform pay_check.must_fail('ledger is edited', 'update public.brand_ledger set amount_cents = 1', 'permission denied');
  perform pay_check.as_owner();
  perform pay_check.must_fail('ledger is edited by the server', 'update public.brand_ledger set amount_cents = 1', 'append_only');
  perform pay_check.must_fail('ledger is deleted', 'delete from public.brand_ledger', 'append_only');

  -- Deleting the brand and the shopper keeps the records.
  delete from public.brands where id = shop;
  delete from public.users where id = shopper;
  select count(*) into n from public.brand_ledger where brand_name = 'Pay check';
  if n < 10 then raise exception 'the ledger did not survive its brand'; end if;

  raise notice 'All payment checks passed.';
end $$;

rollback;
