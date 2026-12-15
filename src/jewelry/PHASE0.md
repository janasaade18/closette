# Jewelry measurement — Phase 0

Brand-side necklace measurement for Closette Shop products. **No live AR try-on** in this phase.

## Category structure

| Field | Value |
| --- | --- |
| Brand product `category` | `Jewelry` |
| Brand product `subcategory` | `necklace` |
| `jewelry_kind` | `necklace` |

Muse garment taxonomy still uses `accessories` / `other-accessories` for closet photos. Brand Shop jewelry is labeled **Jewelry** so brands pick it clearly. Phase 0 auto-measure is **necklace only**.

## Display vs measurement images

- **Display photo** → stored in Supabase Storage; path saved on `image_path` (existing brand upload convention). Optional absolute `image_url` override still works for seeds. Shop thumbnail = `image_url` if set, else public URL of `image_path`.
- **Measurement photo** → optional `measure_image_path` under `{brandId}/measurements/…`. If the brand uses the display photo for AI, leave `measure_image_path` null and send that image to `POST /jewelry/measure`.

Shop public fetches strip measurement paths and AI metadata. Shop never shows `measure_image_path` as the product image.

## Confirmation rules

- AI returns `detected` only — never auto-confirmed.
- Brand must tap **Confirm** before save when status is `detected`.
- Editing confirmed values returns status to `detected` until re-confirm.
- Updates never overwrite `confirmed` / `manual` rows with unconfirmed `detected` values unless the brand confirms again.

## Measurement definitions

| Field | Meaning |
| --- | --- |
| `necklace_length_mm` | Estimated **full wearable chain length** along the chain from one end to the other, **excluding the pendant**. Not flat-lay end-to-end chord, not vertical drop, not image bounding-box size. |
| `necklace_width_mm` | Estimated median chain thickness. |
| `pendant_diameter_mm` | Estimated pendant diameter when a pendant is visible; otherwise null. |

These are **image-based estimates** using visual appearance and jewelry priors. They are **not** certified physical measurements. Brands must review and confirm (or enter manually).

### Style priors (prompt guidance)

- Choker ≈ 350–400 mm  
- Princess ≈ 430–480 mm  
- Matinee ≈ 500–600 mm  
- Opera ≈ 700–900 mm  

## API

`POST /jewelry/measure` — multipart `image` (+ optional `kind=necklace`). Returns estimates only; does **not** persist to `brand_products`.

Model version: `jewelry-measure-v0` (Gemini multimodal via `GEMINI_API_KEY`).

## Confidence bands (UI)

| Band | Score | Copy intent |
| --- | --- | --- |
| High | ≥ 0.75 | Structure looked clear; still an estimate — review before save. |
| Medium | ≥ 0.45 and &lt; 0.75 | Estimates; please review carefully. |
| Low | &lt; 0.45 | Uncertain; manual review strongly recommended. |

High confidence does **not** mean laboratory accuracy.

## `measure_status`

| Status | Meaning |
| --- | --- |
| `pending` | Not completed |
| `detected` | AI returned estimates; brand has not confirmed |
| `confirmed` | Brand explicitly confirmed (possibly after edits) |
| `manual` | Brand entered/accepted values manually |
| `failed` | AI could not produce usable estimates |

Unconfirmed AI estimates must not be stored as final confirmed product measurements.

## `try_on_enabled`

Set `true` only when:

1. `jewelry_kind = necklace`
2. `necklace_length_mm` and `necklace_width_mm` are valid (&gt; 0)
3. `measure_status` is `confirmed` or `manual`

Do **not** enable try-on merely because a measure image was uploaded or AI returned unconfirmed estimates.

## Out of scope

Live AR try-on, overlay assets, physical scale markers (rulers/cards), rewriting Muse ranker.
