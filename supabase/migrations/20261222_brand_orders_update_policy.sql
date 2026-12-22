-- Allow brand owners to update order status for their own brand's orders.
drop policy if exists "product_orders_update_brand_owner" on public.product_orders;
create policy "product_orders_update_brand_owner"
  on public.product_orders
  for update
  to authenticated
  using (
    exists (
      select 1
      from public.brands b
      where b.id = brand_id
        and b.owner_user_id = auth.uid()
    )
  )
  with check (
    exists (
      select 1
      from public.brands b
      where b.id = brand_id
        and b.owner_user_id = auth.uid()
    )
  );
