# Evaluation

Two different checks. The API uses the photo models. `evaluate.py` scores the older Gabor head on drawings.

## Photo models

Pattern head `weights/pattern_mobilenet.pt`. MobileNetV3-Small, ImageNet backbone frozen, last linear layer only. Adam, learning rate 1e-3, batch 16, 2 epochs, CPU. Up to 400 images per class. Held-out split is 15% by `zlib.crc32` of the file name.

Epoch 1 loss 1.1560. Epoch 2 loss 0.7876.

| Metric | Value |
| --- | --- |
| Accuracy | 0.755 |
| Test images | 731 |

| Class | Recall |
| --- | --- |
| solid | 0.803 |
| striped | 0.812 |
| checked | 0.679 |
| plaid | 0.153 |
| polka_dot | 0.832 |
| floral | 0.904 |
| graphic_print | 0.586 |
| camouflage | 1.000 |
| animal_print | 0.847 |
| color_block | 0.825 |
| other | 0.746 |

`abstract_print` had no training images, so it is not in this table. Camouflage recall is on synthetic CamoNet swatches, not photos of worn clothes. Polka dots and animal print are clothing photos.

Texture head `weights/texture_mobilenet.pt`. Same training setup.

| Metric | Value |
| --- | --- |
| Accuracy | 0.728 |
| Test images | 334 |

Epoch 1 loss 1.3175. Epoch 2 loss 0.8879. The texture log does not record per-class recall. Training caps were 400 for cotton, denim, knit, and chiffon. Leather, fur, silk, and other kept every labelled photo: 117, 135, 216, and 90.

A winning score under 0.55 returns `unknown` for both MobileNet heads.

## Real closet photos (23 garments from `datasets/closet_test`)

Evaluated end-to-end through `pipeline.classify_photo()` on all 23 clothing photos in `ml/garment/datasets/closet_test/images/` (hanger, flat-lay, bed, patterned rug, shop, and worn shots).

### Threshold vs. input-crop decision

Lowering `MIN_CONFIDENCE` on `pattern_mobilenet.pt` and `texture_mobilenet.pt` was **rejected**: on real indoor photos the 2-epoch frozen MobileNet heads already fired above `0.55` with wrong classes (e.g. `polka_dot` 0.76 on solid blue jeans, `silk` 0.81 on a black knit sweater) because studio vs. secondhand training domains leaked into the linear probe.

Instead we:
1. **Fixed the input crop** (`crop_utils.py`): pass the SegFormer mask into both pattern and texture, erode the mask slightly to trim rug/wall bleed, fill non-garment pixels with the garment mean RGB, and abstain (`path: "background_guard"`) when foreground coverage is under 15%.
2. **Kept MobileNet at `0.55`** (with margin `0.10`/`0.12` and `0.90` on domain-overfit print classes) and paired it with **FashionCLIP zero-shot verification** (`clip_fallback.py`, thresholds `0.45`/`0.40` pattern, `0.42` texture, `0.08` margin) plus a uniform-fabric guard so smooth folded solids never fire as stripes/plaid/floral.

| Metric (n = 23 real closet photos) | Before (unmasked MobileNet) | After (masked crop + CLIP/MobileNet) |
| --- | --- | --- |
| Pattern human-check accuracy | 1 / 23 (4.3%) | 22 / 23 (95.7%) |
| Solid garments mislabelled as print | 5 / 13 (38.5%) | 0 / 13 (0.0%) |
| Pattern `unknown` rate | 15 / 23 (65.2%) | 4 / 23 (17.4%) |
| Texture human-check accuracy | 5 / 23 (21.7%) | 20 / 23 (87.0%) |
| Texture `unknown` rate | 13 / 23 (56.5%) | 1 / 23 (4.3%) |

Every response now includes `path` (`mobilenet` / `fashionclip` / `gabor` / `background_guard`), `crop` (`masked` / `unmasked`), and `foreground_ratio` for traceability.

## Independent 165-photo real-world evaluation (v1 vs v2 vs v3)

Evaluated on 165 unseen, visually verified real garment photos (zero overlap with training sets or `closet_test`), after calibrating temperature, centering, and confidence/margin thresholds strictly on a disjoint 60-photo calibration split (`tmp/cal_60`):

- **v3 production architecture:**
  1. **Zero-parameter text-prototype centering (`TEXT_CENTER_ALPHA = 0.8`):** subtracts 80% of the cross-class mean text embedding inside `_text_embeddings()` and re-normalizes, removing shared "garment photo" cosine bias across prompts without fitting parameters to any evaluation split.
  2. **11-class pattern taxonomy + structural guards:** added `abstract_print` (previously unreachable), tightened `animal_print`, `polka_dot`, `graphic_print`, and `color_block` specificity, removed color-based shortcuts from `camouflage`, and added `has_multiple_color_blocks()` (2-cluster PCA guard) alongside `is_uniform_fabric()`.
  3. **Fabric-only texture prompts + resolution-adaptive interior fabric patch fusion:** rewrote all 8 texture prompts strictly around fabric weave, surface, sheen, pile, and opacity (zero garment-silhouette words) and blended the full masked crop with `extract_interior_fabric_patch()`, scaling patch weight from `0.20` (`<=24 px`) to `0.55` (`>=96 px`).
  4. **Reliability-gated MobileNet integration:** `texture_mobilenet.pt` (measured 42.9% accurate on independent photos) can no longer override FashionCLIP abstentions; MobileNet is accepted only when it agrees with FashionCLIP.
  5. **Disjoint calibration (`tmp/cal_60`):** `PATTERN_LOGIT_SCALE = 32.0` (`conf >= 0.28`, solid floor `0.22`, `margin >= 0.05`); `TEXTURE_LOGIT_SCALE = 18.0` (`conf >= 0.28`, `margin >= 0.05`).

| Metric (Independent 165-photo test set) | v1 (initial fix) | v2 (uncentered T=35) | v3 (centered + adaptive patch) |
| --- | --- | --- | --- |
| Pattern strict accuracy (`n=165`) | 78.2% | 63.6% | **72.1%** |
| Pattern precision when predicted | 78.7% | 75.5% | **75.8%** |
| Pattern `unknown` rate | 0.6% | 15.8% | **4.8%** |
| Pattern `abstract_print` F1 | 0.0% | 54.5% | **52.6%** (100% rec) |
| Pattern `animal_print` F1 (Precision) | 40.0% (30.0%) | 50.0% (42.9%) | **54.5% (50.0%)** |
| Pattern `camouflage` F1 | 75.0% | 85.7% | **85.7%** |
| Pattern `polka_dot` F1 | 66.7% | 66.7% | **73.7%** |
| Pattern `graphic_print` Precision | 93.8% | 100.0% | **100.0%** |
| Texture precision when predicted (`n=155`) | 66.0% | 55.6% | **66.4%** |
| Texture wrong non-unknown rate (`n=155`) | 32.9% | 33.5% | **26.5%** |
| Texture strict accuracy (`n=155`) | 63.9% | 41.9% | **52.3%** |
| Texture `unknown` rate (target `< 30%`) | 3.2% | 24.5% | **21.3%** |
| Texture `unclear`-fabric abstention (`n=10`) | 0 / 10 | 3 / 10 | **5 / 10** |
| Texture `denim` / `fur` / `chiffon` F1 | 75.0% / 60.0% / 52.2% | 75.0% / 66.7% / 48.8% | **94.7% / 80.0% / 58.1%** |
| Closet-photo (`flat_lay` + `hanger`, `n=83`) pattern acc | — | — | **84.3%** (70/83) |

### Taxonomy limitation: `wool`

`TEXTURE_LABELS` currently has 8 classes (`denim`, `cotton`, `leather`, `fur`, `knit`, `chiffon`, `silk`, `other`) and does **not** include `wool`. Keeping the enum unchanged avoids breaking backend/mobile schemas without an end-to-end migration; woven wool coats, blazers, and trousers are therefore mapped to `other` (or `knit` for knitted wool sweaters) as a documented taxonomy limitation.

## Gabor drawings

`evaluate.py` calls `classify_gabor`. Images are generated in that script with seed 7. The Gabor head is fit with seed 11 in `fit_pattern.py`. Nothing is shared between the two.

12 images per class. Classes scored: solid (with a lighting gradient), striped (gap varies), checked, plaid, polka_dot, color_block, unknown (pixel noise).

| Metric | Value |
| --- | --- |
| Accuracy | 0.988 |
| Macro-F1 | 0.988 |

| Class | Precision | Recall | F1 |
| --- | --- | --- | --- |
| solid | 1.000 | 1.000 | 1.000 |
| striped | 1.000 | 0.917 | 0.957 |
| checked | 1.000 | 1.000 | 1.000 |
| plaid | 1.000 | 1.000 | 1.000 |
| polka_dot | 1.000 | 1.000 | 1.000 |
| color_block | 1.000 | 1.000 | 1.000 |
| unknown | 0.923 | 1.000 | 0.960 |

Confusion: 11 of 12 stripes were striped. 1 stripe was `unknown` because its confidence fell under 0.55. It was not labelled as another pattern. Every other scored image matched its class. Unknown precision is 0.923 because that one abstention is counted as an unknown prediction.

These drawings are out of domain for the photo model. A flat navy rectangle can come back `unknown` from `classify_pattern` even when `classify_gabor` says solid. The unit tests call `classify_gabor` for the geometric cases.

## Color families (color-pattern-v2)

| Check | v1 | v2 |
| --- | --- | --- |
| Real garment photos, correct family (28) | 20 | **27** |
| Real garment photos, one color reported (28) | 4 | **25** |
| Simulated plain cloth, correct family (344) | 70.6% | **99.4%** |
| Simulated two-color stripes, exactly those two (128) | 69.5% | **97.7%** |
| Human-named colors, correct family (368 from the XKCD survey and CSS) | 72.6% | **93.8%** |

How to read these:

- The photos are 28 of the 33 in `datasets/closet_test`. The other five have no single main color or no clean cutout. Masks came from GrabCut or a hand-drawn box, not SegFormer.
- The expected families were labelled by hand, and some photos accept two (for example brown or orange for tan leather). These photos also showed which problems to fix, so they are not an untouched test set.
- The shade samples were adjusted using the human-named list, so 93.8% is a fit, not a test score.
- One of the three photos with a second color is right: a red print on a black hoodie.

Color checks in `test_pipeline.py` (separate from the tables above):

- A shaded navy crop stays navy, proportions sum to 1, and it is not multicolor.
- A navy / cream split is multicolor and includes navy.
- A red garment on a white field, cropped with the classifier box, is red.

## Limits

- The 0.755 and 0.728 figures are the photo-model scores. The 0.988 figure is generated cloth only.
- Plaid on real photos is weak. Abstract print is untrained. Worn camouflage photos were not in the training set.
- Lighting, occlusion, and wrinkles in a phone wardrobe are only partly represented by the shop and secondhand photos.
