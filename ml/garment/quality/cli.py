"""Lighting check or full save-prep (classify + cutout), as a cold one-off process.

The ML service's /v1/garments/save-prep does the same without reloading models.

Examples:
  python -m quality.cli photo.jpg --mode lighting
  python -m quality.cli photo.jpg --mode prepare --cutout-out cutout.png
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from PIL import Image, ImageOps, UnidentifiedImageError

from quality.lighting import score_lighting

GARMENT_ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    parser = argparse.ArgumentParser(description="Garment lighting and save prep")
    parser.add_argument("image", type=Path)
    parser.add_argument("--mode", choices=("lighting", "prepare"), default="lighting")
    parser.add_argument("--cutout-out", type=Path, help="Where to write the RGBA PNG")
    parser.add_argument("--k", type=int, default=6)
    args = parser.parse_args()

    try:
        image = ImageOps.exif_transpose(Image.open(args.image)).convert("RGB")
    except (OSError, UnidentifiedImageError) as error:
        print(json.dumps({"status": "failed", "error": str(error)}))
        raise SystemExit(1) from error

    lighting = score_lighting(image)
    if args.mode == "lighting":
        print(json.dumps(lighting, indent=2))
        return

    if str(GARMENT_ROOT) not in sys.path:
        sys.path.insert(0, str(GARMENT_ROOT))
    from inference.pipeline import build_default_pipeline
    from quality.save_prep import encode_cutout, prepare_save

    prepared = prepare_save(build_default_pipeline(), image, k=args.k)
    payload = prepared.payload
    payload["cutout_path"] = None
    if prepared.cutout is not None:
        data, mime = encode_cutout(prepared.cutout)
        extension = ".png" if mime == "image/png" else ".webp"
        cutout_path = args.cutout_out or args.image.with_name("cutout" + extension)
        cutout_path.write_bytes(data)
        payload["cutout_path"] = str(cutout_path)
        payload["cutout_mime"] = mime
    print(json.dumps(payload, indent=2, default=_json_default))


def _json_default(value):
    if isinstance(value, Path):
        return str(value)
    raise TypeError(f"Object of type {type(value)} is not JSON serializable")


if __name__ == "__main__":
    main()

