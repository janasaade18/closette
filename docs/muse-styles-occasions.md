# Muse styles, occasions, product sizes, and corrections

## Canonical style tags

`muse/schemas/constants.js` defines the 10 canonical `STYLE_TAGS`:

`minimal`, `streetwear`, `polished`, `sporty`, `classic`, `boho`, `y2k`, `modest`, `elegant`, `vintage`.

`normStyle()` normalizes both garment/product `style_tags` (in `muse/schemas/garment.js`) and `profile.preferred_styles` (in `muse/pipeline.js`).

### Why `"polished"` instead of `"smart-casual"`

`"smart-casual"` is an **occasion**. Storing the style label `"Smart casual"` / `"smart-casual"` as `"polished"` guarantees that `rank.js`'s `occasionMatch` (`item.styleTags.includes(context.occasion)`) never treats a style tag as a `1.0` occasion match.

### Style derivation

`deriveStyleTags()` in `muse/schemas/garment.js` (driven by the exported `STYLE_DERIVATION_RULES` table) derives style tags from subcategory, primary color, and pattern when `style_tags` is empty:

- **minimal**: `solid` pattern and neutral primary color (`NEUTRAL_COLORS`)
- **streetwear**: `hoodie`, `sweatshirt`, `sneakers`, or graphic print
- **polished**: `shirt`, `polo`, `chinos`, `blazer`, `flats`, `boots`
- **sporty**: `leggings`, `sneakers`, `sweatshirt`, `hoodie`, `tank-top`
- **classic**: (`shirt`, `trousers`, `coat`, `trench-coat`, `blazer`, `sweater`, `formal-shoes`) and pattern in `solid`, `stripes`, `checks`
- **boho**: `floral` pattern, or (`skirt`, `dress`, `blouse`, `sandals`) in earthy colors (`brown`, `tan`, `beige`, `olive`, `rust`, `cream`, `khaki`, `camel`)
- **y2k**: `animal_print` pattern, or (`skirt`, `jeans`, `tank-top`) in `pink`, `lime`, or `denim`
- **modest**: `trousers`, `coat`, `sweater`, `shirt`, `dress`
- **elegant**: `solid` pattern and (`heels`, `blouse`, `dress`, `blazer`, `coat`, `formal-shoes`)
- **vintage**: `plaid`, `checks`, `polka_dot`, or denim `jacket`

Explicit `style_tags` set by a user or brand **replace** derived tags. `itemPreScore()` adds `+1` when any item style tag is in `profile.preferredStyles`.

## Occasions and `"athletic"`

- `"athletic"` is in `KNOWN_OCCASIONS` and has its own row in `FORMALITY_RANK` (`athletic: 1, casual: 0.6, smart-casual: 0.15, work: 0.05, formal: 0`).
- `inferFormality()` in `muse/schemas/garment.js` infers `"athletic"` when `formality` is omitted for `leggings`, `sports bra`, `joggers`/`track pants`, `running shoes`/`trainers`, and `sports tops`.
- Hard rule in `muse/compatibility_rules/rules.js`: for `occasion: "athletic"`, any item or outfit with `heels`, `formal-shoes`, or formal-formality footwear is rejected (`occasion_formality`).
- `muse/ranking/learned.js` keeps its 4-element `OCCASIONS` list (`casual`, `smart-casual`, `work`, `formal`) so the 18-feature vector stays compatible with exported `ranker-v1` weights without retraining; `"athletic"` one-hots to `[0, 0, 0, 0]`.

### Occasion fallback

When the requested occasion yields no valid outfits, `muse/pipeline.js` retries with `occasionFallbackOrder(occasion)` (ordered by descending `FORMALITY_RANK` affinity, e.g. `formal → work → smart-casual → casual`).

Every recommend response includes:

- `occasion_requested`: the occasion sent in the request (or `null`)
- `occasion_used`: the occasion that produced the returned outfits (equals `occasion_requested` when no fallback was needed)
- `occasion_fallback`: `true` if a fallback occasion was used, otherwise `false`

## Product sizes (`brand_products.sizes`)

Migration `supabase/migrations/20261223_product_sizes_corrections.sql` adds:

- `sizes text[] not null default '{}'`

Validated by `public.brand_products_sizes_valid(text[])` (immutable): every element must be either an uppercase letter size in `('XS', 'S', 'M', 'L', 'XL')` or an EU shoe size matching `'^(3[4-9]|4[0-8])(\.5)?$'` (`34` through `48.5`, optional `.5`).

## Brand corrections (`brand_products.corrected_fields`)

Migration `supabase/migrations/20261223_product_sizes_corrections.sql` adds:

- `corrected_fields text[] not null default '{}'`

Allowed values: `'subcategory'`, `'primary_color'`, `'pattern'`. When the background photo checker (`src/products/product-photo.service.ts`) writes detected details on a check or re-check, it **never overwrites** any field listed in `corrected_fields`. Existing `brand_products` RLS is unchanged.
