# Garment classification

One photo returns the primary garment from the type model, plus color, pattern, and fabric texture.

`RESEARCH.md` is the method choice. `DATASETS.md` is the source and license list. `EVALUATION.md` is the held-out scores.

## Setup

From `closette/backend`:

```powershell
pip install -r ml/garment/color_pattern/requirements.txt
pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
pip install pyarrow
```

`pillow` and `numpy` run color and the Gabor fallback. Pattern and texture labels use the saved MobileNet heads:

- `weights/pattern_mobilenet.pt`
- `weights/texture_mobilenet.pt`

`weights/pattern_head.npz` is the Gabor fallback used when the pattern file is missing. The first call rebuilds it with `fit_pattern.py`.

## Usage

```powershell
cd ml/garment/color_pattern
python pipeline.py path\to\photo.jpg
python pipeline.py path\to\photo.jpg --classification ..\detections.json
```

`detections.json` is optional. Omit it and `pipeline.py` asks the garment-type model for one primary garment: SegFormer for the box and mask, FashionCLIP for the name. A MobileNet checkpoint is used only when it covers the full taxonomy. Pass the file to reuse boxes that already include `group`, `type`, `confidence`, and `box`.

The API route is `POST /garments/appearance` (`file`, optional `classification` JSON, optional `k` from 5 to 8). It runs this same script and returns one object per garment.

```python
from pipeline import classify_photo

print(classify_photo("photo.jpg"))
```

## Response

`status` is `success`, `review`, `unclear`, or `failed`. `unclear` and `failed` return `garments: []`. A failed photo includes an `error`. Proportions inside each color sum to 1. Color, pattern, and texture all use the SegFormer mask when one is returned: non-garment pixels inside the bounding box are filled with the garment mean RGB after a light edge erosion, and crops with less than 15% garment foreground abstain (`path: "background_guard"`) so walls, floors, and rugs cannot vote.

### Color families and shades

Each color has a `family` (white, black, grey, blue, red, yellow, orange, green, purple, pink, beige, brown) and a shade in `name`: a lime shirt is `green` / `lime`. Two lime shirts get the same shade even when their hex values differ.

K-Means finds the clusters, then clusters that are one cloth in different light are joined: a shadow keeps the fabric's hue with less light, and shine is a small, paler area of the same hue. Shades of one family are reported once. A second color is reported when it covers at least 12% of the garment, and `is_multicolor` is true from 18%.

`color_families.json` is shared with Muse (`muse/schemas/constants.js`) and the app (`colorFamilies.ts`). Change them together; the golden tests catch a difference.

### Pattern & texture thresholds and paths

We **kept** `MIN_CONFIDENCE = 0.55` on the MobileNetV3-Small heads (and added a `0.10`/`0.12` top-2 margin gate plus `0.90` on domain-overfit print classes) instead of lowering MobileNet thresholds, because real closet testing showed the 2-epoch frozen MobileNet heads false-positived as `polka_dot`/`animal_print`/`silk` on plain indoor photos. Instead, we fixed the **input crop** (eroded SegFormer mask fill + foreground-ratio guard) and paired MobileNet with **FashionCLIP zero-shot verification** (`clip_fallback.py`, reusing `ml/garment/weights/fashion-clip/` with `0.45`/`0.40` pattern and `0.42` texture floors + `0.08` margin).

Each `pattern` and `texture` object logs which path ran (`path`: `mobilenet`, `fashionclip`, `gabor`, `background_guard`, or `none`), whether the crop was masked (`crop`: `masked` or `unmasked`), and `foreground_ratio`.

`model_version` is `color-pattern-v2`.

```json
{
  "status": "success",
  "garments": [
    {
      "group": "top",
      "type": "t-shirt",
      "confidence": 0.91,
      "box": [10, 10, 200, 300],
      "color": {
        "primary": { "name": "navy", "family": "blue", "hex": "#1C2A5C", "proportion": 0.62 },
        "secondary": [{ "name": "white", "family": "white", "hex": "#F5F5F0", "proportion": 0.38 }],
        "is_multicolor": true
      },
      "pattern": { "primary": "striped", "confidence": 0.81, "path": "fashionclip", "crop": "masked", "foreground_ratio": 0.68 },
      "texture": { "primary": "cotton", "confidence": 0.89, "path": "fashionclip", "crop": "masked", "foreground_ratio": 0.68 }
    }
  ],
  "model_version": "color-pattern-v2"
}
```

## Tests

```powershell
cd ml/garment/color_pattern
python -m unittest test_pipeline.py test_color.py
python evaluate.py
```

`evaluate.py` scores the Gabor head on generated cloth. The photo-model scores are in `EVALUATION.md`.

## Limitations

- Shades come from a fixed list (`color_families.json`). An unusual dye lands on the nearest one.
- White in shade can read as light grey, and a black piece with strong shine can read as charcoal. The user can pick another family before saving.
- Plaid is weak on the photo model. Abstract print has no training photos. Camouflage was trained on synthetic swatches.
- Leather, fur, silk, and other had fewer than 220 images each.
- Color uses the SegFormer mask when the type model returns one. A loose box with no mask still includes background.
- Pattern and texture heads are in `ml/garment/color_pattern/weights`. FashionCLIP and SegFormer are in `ml/garment/weights` and load from disk. A pull brings them in. The API does not download them again.
