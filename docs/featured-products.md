# Featured brand products

A brand owner or an admin can feature products from that brand's catalog. The limit is enforced in the database.

## Columns

On `public.brand_products`:

| Column | Rule |
| --- | --- |
| `is_featured` | `boolean not null default false` |
| `featured_at` | Set when the product becomes featured. Cleared when it is unfeatured. |

Apply `supabase/migrations/20261221_featured_products.sql`. Existing RLS is unchanged. Owners already update their own products, and admins already update any product.

## Limit

Each brand may have at most 4 featured products. Featuring a 5th raises `featured_limit_reached`. The app should show: **Unfeature one to feature this.**

Unfeature one product, then featuring another works again. One brand's featured count does not affect another brand.

## App query

Show a product in the featured row only when all of these are true:

- `is_featured = true`
- the product `is_active = true`
- the brand `is_active = true`
- it has a photo: `image_path` or `image_url` is not null

Order by `featured_at desc`.
