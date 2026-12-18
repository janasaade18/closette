# Lighting check

Used by the phone camera and by the server before classify, appearance, and save.

The check is meant to match a person looking at a closet photo. Mild problems get a hint and the photo can continue. Only a frame that is near-black, blown out, or almost without detail is blocked.

`TOO_DARK` was lowered on purpose. The old single cutoff was mean luma 55, which rejected usable indoor phone photos. The new lines are warn below 45 and fail below 25. Raising the old 55 would have rejected even more photos.

## Severities

| severity | ok | What the app does |
| --- | --- | --- |
| `good` | true | Clear border. Capture and save may proceed. |
| `warn` | true | Amber hint. The photo continues. |
| `fail` | false | Red border. Block capture, classify, and save. |

`ok` stays `severity != "fail"`, so older clients that only read `ok` keep working. A warn is not a block.

A result is `fail` when any check is at fail level, when the score is below `SCORE_FLOOR` (0.25), or when 3 or more warn issues happen together. Otherwise any warn issue makes it `warn`. No issues means `good`.

Uneven light alone never fails. Window light or a lamp on one side is normal.

## Thresholds

Luma is Rec. 601: `0.299 R + 0.587 G + 0.114 B` on 0–255 sRGB.

| Check | Warn | Fail | Plain words |
| --- | --- | --- | --- |
| Too dark (`too_dark`) | mean < 45 | mean < 25 | Dim indoor light is a hint. Near-black cannot be read. |
| Too bright (`too_bright`) | mean > 215 | mean > 238 | A bright room is a hint. A washed-out frame is blocked. |
| Low contrast (`low_contrast`) | std < 14, and only if mean < 110 | std < 7, and only if mean < 110 | Flat colour is a hint. Almost no detail is blocked. A bright solid frame is not judged on contrast. |
| Shadow clip (`shadow_clip`) | 35% or more of pixels have luma < 25 | 65% or more crushed, and std < 12, and mean < 40 | Some deep shadow is a hint. Fail only when the frame is crushed and has no texture. Black jeans or a navy knit with visible weave must pass. |
| Highlight clip (`highlight_clip`) | 18% or more of pixels have luma > 245 | 45% or more | A few shiny spots are a hint. A large blown patch is blocked. |
| Uneven light (`uneven_shadow`) | quadrant spread >= 60 | never | Measured on a downscaled, lightly blurred luma so fabric texture does not count. Side light is a hint only. |

## Response

Every old field is still present. `severity`, `blocking`, and `warnings` are new.

```json
{
  "ok": true,
  "score": 0.78,
  "severity": "warn",
  "issues": ["too_dark"],
  "blocking": [],
  "warnings": ["too_dark"],
  "guidance": "A bit dim. Add a lamp if you can.",
  "metrics": {
    "mean_luma": 36.4,
    "std_luma": 18.2,
    "shadow_frac": 0.12,
    "highlight_frac": 0.0,
    "uneven": 8.5
  }
}
```

- `issues` lists every detected id, same ids as before: `too_dark`, `too_bright`, `low_contrast`, `shadow_clip`, `highlight_clip`, `uneven_shadow`.
- `blocking` lists ids at fail level. `warnings` lists ids at warn level.
- `guidance` is one friendly sentence for the most important issue. A fail issue wins over a warn. A good frame says `Lighting looks good.`

## App rule

- `fail`: red border and block.
- `warn`: amber hint, but continue.
- `good`: clear.

## Calibrate on real photos

From `ml/garment`, point the script at a folder of phone photos:

```bash
python -m quality.calibrate_lighting path/to/photos
```

It prints one row per jpeg, png, or webp: file, mean, std, shadow_frac, highlight_frac, uneven, score, severity, issues. Use that table when tuning the thresholds above.
