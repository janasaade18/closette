"""How long each step takes on this computer, and which chip runs it.

    python speed_check.py photo.jpg

Use a photo straight from a phone: small test pictures hide slow steps.
"""

from __future__ import annotations

import argparse
import logging
import time
from pathlib import Path

from inference.analyze import analyze_photo, color_pattern_module, warm_up
from inference.device import chosen
from inference.pipeline import build_default_pipeline
from inference.validate import PHOTO_MAX_SIDE, load_image
from quality.lighting import score_lighting
from quality.save_prep import encode_cutout, prepare_save


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("photo", type=Path)
    args = parser.parse_args()
    logging.basicConfig(level=logging.WARNING)
    logging.getLogger("closette.garment").setLevel(logging.INFO)

    def timed(name, work):
        started = time.perf_counter()
        result = work()
        print(f"{name:<34}{time.perf_counter() - started:7.2f} s", flush=True)
        return result

    data = args.photo.read_bytes()
    pipeline = build_default_pipeline()
    timed("Start (once)", lambda: warm_up(pipeline))
    print("Runs on:", ", ".join(f"{name}: {device}" for name, device in chosen().items()) or "cpu", "\n")

    photo = timed("Open and shrink the photo", lambda: load_image(data, max_side=PHOTO_MAX_SIDE))
    timed("  Lighting", lambda: score_lighting(photo))
    typed = timed("  Type", lambda: pipeline.predict_image(photo))
    cp = color_pattern_module()
    if typed.get("bbox"):
        item = cp._item_from_type(typed)
        place = {"box": item["box"], "mask": item["mask"]}
        timed("  Color", lambda: cp.extract_colors(photo, **place))
        timed("  Pattern", lambda: cp.classify_pattern(photo, **place))
        timed("  Texture", lambda: cp.classify_texture(photo, **place))
    result = timed("SORT, all together", lambda: analyze_photo(pipeline, photo))
    known = {key: result.get(key) for key in ("category", "subcategory")}
    prepared = timed("CUTOUT (while the user reads)", lambda: prepare_save(pipeline, photo, known=known))
    if prepared.cutout is not None:
        encoded, _ = timed("  Make the file", lambda: encode_cutout(prepared.cutout))
        print(f"\n{result.get('subcategory')}, cutout {prepared.cutout.size}, {len(encoded) // 1000} KB")


if __name__ == "__main__":
    main()
