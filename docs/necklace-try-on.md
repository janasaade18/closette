# Necklace try-on

Phase 1 is a catalog and API for a live necklace overlay from Closette Shop. The phone draws the overlay. This backend does not do camera capture, face or neck landmarks, AR rendering, 3D, rings, bracelets, watches, or size recommendations.

## Category decision (Option A)

Shop necklaces use category `Jewelry` and subcategory `necklace`. That is the structure already used by the merged Phase 0 jewelry work and the mobile product form. See [src/jewelry/PHASE0.md](../src/jewelry/PHASE0.md).

Phase 0 stores brand products as `Jewelry` / `necklace` and turns `try_on_enabled` on when measurements are confirmed or entered manually. Putting try-on necklaces in `Accessories` would split the same product across two categories. `Accessories` stays the shop category for belts, scarves, and hats.

Muse closet taxonomy is unchanged. Accessories there are still hat, scarf, belt, bag, gloves, and other-accessories. This try-on work does not add `necklace` to that list.

Only `necklace` is allowed in `jewelry_kind`. Rings, bracelets, and watches stay out of scope.

## Columns

All of these are on `public.brand_products`. Every column except `try_on_enabled` is optional. `try_on_enabled` is `not null` and defaults to `false`, so existing rows stay out of try-on and still pass the checks.

| Column | Unit | Rule |
| --- | --- | --- |
| `jewelry_kind` |  | `null` or `necklace` |
| `necklace_length_mm` | mm, clasp to clasp | `null`, or 250–1200. Only when `jewelry_kind` is `necklace` |
| `necklace_width_mm` | mm, chain or band width | `null`, or 0.3–30. Only when `jewelry_kind` is `necklace` |
| `pendant_diameter_mm` | mm | `null`, or 1–100. Only when `jewelry_kind` is `necklace`. `null` means no pendant |
| `try_on_asset_url` |  | `null`, or an `https://` URL whose path ends in `.png` or `.webp` (case-insensitive). A `?query` string is ignored for the extension check |
| `try_on_enabled` |  | `false` by default. The database allows `true` with no overlay URL, because the mobile form sets it when measurements are confirmed or manual |

Consistency checks enforced in the database:

- `jewelry_kind = 'necklace'` requires `category = 'Jewelry'` and `subcategory = 'necklace'`.
- The three millimetre columns must be null unless `jewelry_kind` is `necklace`.
- `try_on_asset_url`, when set, must be `https` and end in `.png` or `.webp`.

`try_on_enabled` does not require `try_on_asset_url` in the database. `GET /brands/products/:id/try-on` returns 422 `try_on_asset_missing` until that URL is present. Follow-up: the mobile form should only set `try_on_enabled` when an overlay asset exists.

The migration does not change existing product fields. If `try_on_enabled` is still null from a partial earlier add, those nulls are set to false so the `not null` constraint can be applied. It does not replace RLS. `brand_products_owner_all`, `brand_products_admin_all`, and `brand_products_public_select` already cover every column. Brand owners and admins can insert and update the new fields. The public select policy still returns them for an active product of an active brand.

## Storage

Bucket `try-on-assets` is public, same pattern as `brand-product-images`.

- Anyone can read.
- A brand owner can insert, update, and delete only inside their own brand folder: `try-on-assets/<brandId>/<file>`.
- An admin can write any object in the bucket.

The database stores the public URL only. It does not store image bytes.

The overlay must be a transparent PNG or WebP of the necklace alone (chain and pendant). A product photo is not an overlay. Product photos stay in `brand-product-images` and in `image_url`.

## Seed products

Fixed ids, upserted by `npm run seed:necklaces`. Brands are looked up by name (`Zara`, `Bershka`). The script stops if either brand is missing and tells you to run the marketplace seed. It does not create brands.

| Id | Name | Brand | Length | Width | Pendant | Try-on |
| --- | --- | --- | --- | --- | --- | --- |
| `d1000000-0000-4000-8000-000000000001` | Diamond Necklace | Zara | 450 | 1.5 | 8 | on |
| `d1000000-0000-4000-8000-000000000002` | Classic Gold Chain | Zara | 500 | 3 | none | on |
| `d1000000-0000-4000-8000-000000000003` | Pearl Pendant Necklace | Bershka | 420 | 1.2 | 12 | on |
| `d1000000-0000-4000-8000-000000000004` | Long Coin Pendant | Bershka | 700 | 2 | 20 | on |
| `d1000000-0000-4000-8000-000000000005` | Silver Choker | Zara | 350 | 4 | none | off, with an overlay URL |

Descriptions start with `[necklace-seed]`. Category is `Jewelry`, subcategory is `necklace`, `jewelry_kind` is `necklace`, `measure_status` is `manual`, `measure_confidence` and `measure_model_version` are null, and `is_active` is true. Overlays stay transparent PNGs.

## How to run it

1. In the Supabase SQL editor, run `supabase/migrations/20261217_necklace_try_on.sql`. The marketplace seed (`20261118_muse_marketplace_seed.sql`) must already have created Zara and Bershka.
2. `npm install`
3. `npm run seed:necklaces`  
   This draws the SVG overlays, writes transparent PNGs and neutral-background JPGs with `sharp`, uploads overlays to `try-on-assets/<brandId>/<productId>.png` and photos to `brand-product-images/<brandId>/<productId>.jpg`, upserts the five rows, then fetches every URL and fails unless the response is HTTP 200 with `image/png`, `image/webp`, or `image/jpeg`. Overlays must be PNG or WebP. It uses `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` from `.env`.
4. Run `supabase/tests/necklace_try_on_checks.sql` in the SQL editor. It checks the columns, the unchanged older products, rejected bad rows, an insert plus an update of length and `try_on_enabled`, and the five seed rows. The whole script is one transaction that rolls back, so the temporary probe row is not kept.
5. Start the API (`npm run start:dev`).
6. `npm run check:necklaces`  
   Base URL is `NECKLACE_API_BASE_URL` or `API_BASE_URL`, otherwise `http://localhost:3000`.

`scripts/necklace-assets/generate.ts` can also be run on its own. The seed calls it.

## API

`GET /brands/products/:id/try-on`

Public. It is not on `BrandsController`, because that controller requires an admin. The response interceptor wraps a success body as `{ success, data, timestamp }`.

```json
{
  "productId": "d1000000-0000-4000-8000-000000000001",
  "name": "Diamond Necklace",
  "kind": "necklace",
  "assetUrl": "https://<project>.supabase.co/storage/v1/object/public/try-on-assets/<brandId>/d1000000-0000-4000-8000-000000000001.png",
  "assetFormat": "image",
  "specs": {
    "necklaceLengthMm": 450,
    "necklaceWidthMm": 1.5,
    "pendantDiameterMm": 8
  },
  "placement": {
    "alignTo": "neck",
    "defaultScale": 1,
    "minScale": 0.55,
    "maxScale": 1.7
  }
}
```

`specs` always includes all three keys. A missing measurement is `null`, not omitted. PostgREST returns numerics as strings; the API converts them to numbers.

Eligibility uses only `jewelry_kind`, `try_on_enabled`, and `try_on_asset_url`. The product name is ignored.

`defaultScale` is `clamp(necklaceLengthMm / 450, 0.55, 1.7)`, rounded to two decimals. If length is missing, it is `1`. The reference length 450 and the limits 0.55 and 1.7 are named constants. Examples: 700 mm → 1.56, 1200 mm → 1.7, 250 mm → 0.56.

Errors use `{ success: false, statusCode, message, code, timestamp }`.

| Status | code | When |
| --- | --- | --- |
| 404 | `product_not_found` | Id is not a UUID, no row, product `is_active` is false, or the brand `is_active` is false. Hidden rows look the same as missing rows. |
| 422 | `not_a_necklace` | `jewelry_kind` is not `necklace` |
| 422 | `try_on_disabled` | The product is a necklace and `try_on_enabled` is false |
| 422 | `try_on_asset_missing` | The overlay URL is missing or is not an https PNG/WebP URL |
| 500 |  | Unexpected Supabase or other failure. Details are logged on the server. The message is generic. |

Example, Silver Choker:

```json
{
  "success": false,
  "statusCode": 422,
  "message": "Try-on is turned off for this product.",
  "code": "try_on_disabled"
}
```

Example, the seeded jumpsuit `a1000000-0000-4000-8000-000000000001`:

```json
{
  "success": false,
  "statusCode": 422,
  "message": "This product is not a necklace.",
  "code": "not_a_necklace"
}
```

## Mobile product form

There is no Nest write API for products. The app writes `brand_products` under RLS, and the database rejects bad rows. Send these columns for a necklace:

- `category`: `Jewelry`
- `subcategory`: `necklace`
- `jewelry_kind`: `necklace`
- `necklace_length_mm`
- `necklace_width_mm`
- `pendant_diameter_mm` (`null` when there is no pendant)
- `try_on_asset_url` (public URL of the transparent PNG or WebP)
- `try_on_enabled`

Upload the overlay to `try-on-assets/<brandId>/<filename>.png` (or `.webp`) before saving the URL. Upload the shop photo separately to `brand-product-images` and store that URL in `image_url`. Do not put the product photo in `try_on_asset_url`.

`JewelryTryOnDto` repeats the database measurement and URL-format rules for a future Nest write path. It allows `tryOnEnabled` without an overlay URL. The try-on API still requires that URL.

Catalog reads that map a `brand_products` row, including Muse marketplace normalization, include `jewelryKind`, `necklaceLengthMm`, `necklaceWidthMm`, `pendantDiameterMm`, `tryOnAssetUrl`, and `tryOnEnabled`. Non-jewelry products get null measurements, a null kind, a null overlay URL, and `tryOnEnabled` false.

## Out of scope

Camera UI, landmark tracking, drawing the overlay, 3D meshes, rings, bracelets, watches, and size recommendations.
