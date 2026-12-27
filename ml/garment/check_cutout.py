"""Which cutout this computer uses, and why BiRefNet doesn't run if it doesn't.

    python check_cutout.py                 # is BiRefNet working?
    python check_cutout.py photo.jpg       # also saves photo_cutout.png to look at

Downloads BiRefNet if it is missing (about 180 MB, once). If the connection
drops, run it again: the download goes on where it stopped.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from quality.matting import shared_matter


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("photo", type=Path, nargs="?")
    args = parser.parse_args()

    matter = shared_matter()
    working = matter.try_download() and matter.ready()
    print()
    if working:
        print(f"OK: cutouts use {matter.model_name}, the good one.")
    else:
        print("PROBLEM:", matter.problem)
        print("Until this is fixed, cutouts use the backup (SegFormer's outline).")

    if args.photo:
        from inference.pipeline import build_default_pipeline
        from inference.validate import PHOTO_MAX_SIDE, load_image
        from quality.save_prep import prepare_save

        photo = load_image(args.photo.read_bytes(), max_side=PHOTO_MAX_SIDE)
        prepared = prepare_save(build_default_pipeline(), photo)
        if prepared.cutout is None:
            print("This photo is refused:", prepared.payload.get("message") or prepared.payload["reason"])
        else:
            target = args.photo.with_name(f"{args.photo.stem}_cutout.png")
            prepared.cutout.save(target)
            print(f"{prepared.payload['garments'][0].get('subcategory')}, cut out by "
                  f"{prepared.payload['cutout_method']}: {target}")


if __name__ == "__main__":
    main()
