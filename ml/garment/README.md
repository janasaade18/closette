# Closette garment classifier

Photograph in, garment category and subcategory out. This package is the server-side pipeline. It does not share code with the foot scanner.

```
photo -> validate -> segment -> crop -> classify -> JSON
```

Segmentation isolates the primary garment. Classification names it. Color extraction and outfit recommendation are separate and are not implemented here.

## Install

From `closette/ml/garment`:

```bash
python -m pip install -r requirements.txt
```

FashionCLIP and SegFormer are already in `weights/fashion-clip` and `weights/segformer`. Pull those folders with Git LFS. Do not download them again. `prefetch.py` is only for replacing those copies.

BiRefNet, which draws closet cutout edges, is not in git. Download it once:

```bash
python prefetch.py --birefnet          # BiRefNet_lite, fine on a laptop CPU
python prefetch.py --birefnet --full   # full BiRefNet, for a GPU; then set CLOSETTE_BIREFNET=full
```

If you skip this, it downloads in the background when the service starts (about
180 MB). Until it is ready, cutouts use a backup, SegFormer's own outline, and
the save response has `"cutout_method": "segformer-outline"`.

To see whether BiRefNet really runs, and why not if it doesn't:

```bash
python check_cutout.py                 # says OK or PROBLEM, and what to do
python check_cutout.py photo.jpg       # also writes photo_cutout.png
```

`GET /health` shows the same in `cutout` and `problem`.

Detector training also needs `ultralytics`. It is not required to run the API.

## Run the API

```bash
python -m uvicorn inference.api:app --host 127.0.0.1 --port 8090
```

```bash
curl.exe -F "image=@photo.jpg" http://127.0.0.1:8090/v1/garments/analyze
curl.exe http://127.0.0.1:8090/health
```

`/v1/garments/analyze` is what the closet upload screen calls: lighting, type,
color, pattern and texture in one response (`appearance` holds color, pattern
and texture). Color, pattern and texture reuse the type model's box and
SegFormer mask. A badly lit photo returns 422 with `error: "bad_lighting"` and
the `lighting` scores. `timing_ms` shows where the time went.

The server loads every model when it starts (about 20 s on a laptop CPU), so
the first photo is as fast as the rest. The first start on a computer with a
graphics chip (NVIDIA or Apple) takes longer: it tries each model on the chip
and on the processor, and keeps the faster one if both give the same answer.
The choice is saved in `weights/devices.json`; delete that file to test again.
`GET /health` shows the choice, and `CLOSETTE_DEVICE=cpu` (or `cuda`, `mps`)
sets it by hand. Set `CLOSETTE_WARMUP=0` to skip that.
`/v1/garments/classify` (type only) and Nest's `/garments/appearance` still work.

Photos are shrunk to 2048 px when they arrive. `photo_id` in the answer stands for
the photo: the cutout starts right after the answer, and `save-prep` takes the id
instead of the photo for 30 minutes (404 `photo_expired` after that). The same
photo sent twice is read once.

**Is it slow?** Run this with a photo straight from a phone. It prints the time of
every step and the chip each model uses:

```bash
python speed_check.py photo.jpg
```

`/v1/garments/product-check` is what Nest calls for every photo a brand uploads.
It answers `approved`, `rejected` (with reasons) or `review`, and describes the
product (type, color, pattern) for Muse. A top and a bottom on a person is a full
outfit, so it is rejected. The rules and limits are in `quality/product_photo.py`.

`/v1/garments/save-prep` is what Nest's `/garments/save` calls: lighting,
garment and the closet cutout (`cutout_base64` plus `cutout_mime`) from the
warm models. Cutouts are WebP, at most 1280 px on the long side: about
50-150 KB instead of a 2-6 MB full-size PNG, so saving and loading the closet
stay quick on a slow connection. `CLOSETTE_CUTOUT_FORMAT=png` keeps the old
full-size PNG. When Nest
passes `known` (the type, color, pattern, texture and box the user confirmed),
those are saved as they are and only SegFormer and BiRefNet run. If this
service is down, Nest falls back to `python -m quality.cli --mode prepare`,
which loads every model from scratch.

Photos are rotated by their EXIF orientation tag on the way in, so boxes,
masks and cutouts match what the phone shows.

One image per request. JPEG, PNG, or WebP, up to 12 MB, at least 32 pixels on the short side. Optional query flags: `include_embedding=true`, `include_mask=false`.

After warm-up, `models.classifier` is `fashion-clip` and `models.segmenter` is `segformer-b2-clothes`.

Classify one file without the server:

```bash
python infer.py photo.jpg
```

## Lighting and cutout save prep

```bash
python -m quality.cli photo.jpg --mode lighting
python -m quality.cli photo.jpg --mode prepare --cutout-out cutout.png
```

`quality/LIGHTING.md` is the contract for the live red border. Nest routes:

- `POST /garments/lighting-check` — hard lighting gate
- `POST /garments/save` — lighting gate, classify, RGBA cutout, Supabase insert

### How the cutout is made

SegFormer is a human-parsing model: it runs on a 512 x 512 copy of the photo and
predicts on a 128 x 128 grid, so its edges are blocks of many pixels. It is good
at saying *which* object is the garment, not at tracing its edge. The cutout
therefore uses two models (`quality/garment_cutout.py`):

1. **BiRefNet** (`quality/matting.py`) predicts a soft alpha matte at 1024 px,
   built for precise background removal.
2. **SegFormer picks the garment.** For flat-lay, hanger and mannequin photos,
   the matte's connected pieces that overlap SegFormer's garment are kept whole,
   so a sleeve SegFormer mislabelled is not cut off. For worn photos (a face or
   hair in frame), SegFormer's garment class is snapped to the real edge with a
   colour-palette band and a guided filter, so arms and the face are removed.
3. **Edge colours are cleaned** (`estimate_foreground`, Forte & Pitie 2021)
   instead of blurring, so there is no halo of the old background.
4. **A lone shoe is not named by SegFormer.** It learned from people, so it can
   call two sandals "top" and "bag" with a speck of "shoe". When nobody wears
   the item, everything SegFormer sees that isn't background counts.
5. **Scraps are never saved.** When BiRefNet can't run or loses the garment,
   `quality/outline.py` cuts along SegFormer's outline. If only scraps are left,
   save-prep answers `bad_cutout` and the app asks for another photo.
6. **Retake tips** come back as `cutout_warnings`: `cut_off` (garment touches
   the photo edge), `busy_background` (uncertain edges), `worn`.

`cutout_method` in the response says which path ran (`birefnet-lite`,
`birefnet-full` or `segformer-outline`).

### Fixing a cutout by hand

`POST /v1/garments/cutout-edit` draws the user's strokes (`quality/refine.py`).
No model runs, so each stroke takes about 0.3 s.

- `save-prep` also returns `source_base64`: the photo around the piece, with the
  automatic cutout as its transparency. Nest keeps it in the private
  `garment-originals` bucket.
- Strokes are lines, not pixels: `{mode: erase|keep, size, smart, points}`. They
  are always drawn on the source, so undo and going back lose nothing.
- **Smart edges:** the middle of the stroke says which colors are meant, the
  area just outside it says what is on the other side. Each spot goes to the
  side it looks like, and a guided filter puts the edge on the photo's edge.
  When both sides look the same, the brush does exactly what was painted.
- Tiny loose specks (under 0.3% of the largest piece) are removed, because the
  crop would include them and show the garment smaller. A small part the user
  brought back stays, and jewelry is left alone.
- `want=cropped` returns the cutout the way the closet shows it, for choosing its
  size. The size itself is only in the picture's address (`&z=1.25`).
- `changed` is the share of the automatic cutout the user changed. The query at
  the end of `20261230_fix_cutout.sql` turns it into a table for the report.

Measured on 31 photos: 371 times a piece of the cutout was removed, or floor was
added, and a rough stroke repaired it. Wrong pixels, as a share of the damage
(median): plain brush 75%, smart brush 7%. The strokes were simulated, not drawn
by people, and the automatic cutout counted as the truth.

To compare old and new cutouts on the test photos:

```bash
python -m quality.compare_cutouts        # writes runs/cutout-compare/
```

The navy column of each contact sheet shows halos that a checkerboard hides.

Apply `supabase/migrations/20261107_garments_wardrobe.sql` and create the `wardrobe-images` bucket before save works.

## What the response means

`category` and `subcategory` are ids from `taxonomy.json` (version 3). `confidence` is the top softmax score between 0 and 1. It is not a calibrated probability.

| status | meaning |
| --- | --- |
| `success` | Score is at least 0.35, the runner-up is not a known lookalike, and the mask agrees |
| `review` | Show the guess and ask the user. `reason` is `low_confidence`, `ambiguous_pair`, or `localization_disagrees` |
| `unclear` | No garment region, not clothing at all (`not_clothing`), or the score is under 0.20. Category and box are null |
| `error` | Bad file or a model failure. HTTP 400, 413, 415, 500, or 503 |

`bbox` is `[x_min, y_min, x_max, y_max]` in the original photo. The origin is the top-left, and the max edges are exclusive. `bbox` and `mask` are null when segmentation did not run or found nothing. They are never filled in with a guess.

The mask is row-major run-length encoding (`encoding: rle-row-major`), starting with background. Long photos are capped at 384 pixels on the long side; `source_width` and `source_height` are the original size.

FashionCLIP embeddings are 512-d and L2-normalized. They are omitted unless `include_embedding=true`. `model_version` is `closet-classifier-v1`.

Full contract: `docs/CONTRACT.md`. Taxonomy: `docs/TAXONOMY.md`.

## Taxonomy in the Nest API

`GET /garments/taxonomy` on the Nest app reads this same `taxonomy.json` and returns the groups. The mobile client should send photos to the Python service above, not to the foot-scan routes.

A correction is stored and is not added to training:

```bash
curl.exe -H "Content-Type: application/json" -d "{\"image_id\":\"photo-1\",\"predicted_category\":\"bottoms\",\"predicted_subcategory\":\"jeans\",\"corrected_category\":\"bottoms\",\"corrected_subcategory\":\"chinos\",\"confidence\":0.4,\"model_version\":\"closet-classifier-v1\"}" http://127.0.0.1:8090/v1/garments/corrections
```

`accepted_for_training` stays false until someone reviews the row in `runs/corrections.jsonl`.

## Data and training

Dataset sources, licenses, and the closet test set are in `docs/DATASETS.md`. The model comparison is in `docs/BENCHMARK.md`.

```bash
python prepare.py --deepfashion2 D:\data\deepfashion2 --fashionpedia D:\data\fashionpedia
python train_classifier.py
python evaluate.py --manifest datasets/closet_test/manifest.csv --images datasets/closet_test/images
```

`train_classifier.py` fine-tunes ImageNet MobileNetV3-Large on the prepared crops (seed 0). If validation top-1 stays under 0.90, rerun with `--backbone efficientnet_b0`. A checkpoint is used by the API only when its labels cover the whole taxonomy. Until then the API stays on FashionCLIP, which can name classes the public datasets do not separate (polo, jeans, trench coat, and the rest of the zero-shot list).

`train_detector.py` fine-tunes YOLOv8n for photos with several garments. The current API assumes one primary garment and uses SegFormer instead.

## Tests

```bash
python -m unittest discover -s tests -v
```

The tests inject a fake classifier and a fake mask. They do not download weights.

## Environment

| variable | effect |
| --- | --- |
| `CLOSETTE_CLASSIFIER=fashion-clip` | Force zero-shot, even if a checkpoint exists |
| `CLOSETTE_CLASSIFIER=mobilenet` | Require `weights/classifier.pt` |
| `CLOSETTE_SEGMENTER=none` | Classify the full frame and return a null box and mask |
| `CLOSETTE_BIREFNET=lite` | Cutout matte model: `lite` (default) or `full` |
