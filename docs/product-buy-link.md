# Product buy link

Buy opens the brand's own product page. The link is stored on the catalog row. A click is recorded in `product_events` for PORTAL-4.

Apply `supabase/migrations/20261221_product_buy_link.sql`.

## Column

`public.brand_products.affiliate_url` is optional text.

- `null` is allowed.
- Otherwise it must start with `https://`, contain no spaces, and be at most 2048 characters.
- `http://`, a bare host, and `javascript:` are rejected.

Owners already update their own products, and admins already update any product. This migration does not change `brand_products` RLS.

## Events

`public.product_events` stores one row per buy click:

| Column | Rule |
| --- | --- |
| `product_id` | The product that was opened |
| `brand_id` | Copied from the product. A client value is ignored. |
| `user_id` | Defaults to the signed-in user |
| `event_type` | Only `buy_click` |
| `source` | Optional: `shop`, `home`, `featured`, `brand_page`, or `miroir` |
| `created_at` | Set by the database |

A missing product raises `product_not_found`.

## RLS

- A signed-in user can insert their own event, and only for an active product of an active brand.
- A brand owner can read events for their brand.
- An admin can read every event.
- There is no update or delete policy. Events are append-only.

## Log a click

```ts
await supabase.from('product_events').insert({
  product_id,
  event_type: 'buy_click',
  source,
});
```

Do not send `brand_id` or `user_id`. The database sets both.
