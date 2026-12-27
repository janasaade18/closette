-- A shopper can report a paid order once it has shipped, not only after it is
-- delivered. Before this, an order that never arrived couldn't be reported.
-- Apply after 20261225_payments.sql. Safe to run again.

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
    and status in ('shipped', 'delivered')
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

revoke all on function public.report_order_problem(uuid, text) from public, anon;
grant execute on function public.report_order_problem(uuid, text) to authenticated;
