-- Allow shoppers to cancel their own pending orders and re-notify admins.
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
  set status = 'cancelled',
      is_read_by_admin = false
  where id = p_order_id
    and user_id = auth.uid()
    and status = 'pending'
  returning * into v_order;

  if not found then
    raise exception 'order_cannot_be_cancelled';
  end if;

  return v_order;
end;
$$;

grant execute on function public.cancel_my_order(uuid) to authenticated;
