"""Print lighting metrics for a folder of real phone photos.

Run from ml/garment:

    python -m quality.calibrate_lighting path/to/photos

Each readable jpeg, png, or webp becomes one row: file, mean, std,
shadow_frac, highlight_frac, uneven, score, severity, issues.
Use the table to tune the warn and fail lines in lighting.py.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from PIL import Image, UnidentifiedImageError

from quality.lighting import score_lighting

SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Score lighting on a folder of closet photos",
    )
    parser.add_argument("folder", type=Path, help="Folder of phone photos")
    args = parser.parse_args()
    folder = args.folder
    if not folder.is_dir():
        print(f"Not a folder: {folder}", file=sys.stderr)
        raise SystemExit(1)

    paths = sorted(
        path
        for path in folder.iterdir()
        if path.is_file() and path.suffix.lower() in SUFFIXES
    )
    if not paths:
        print(f"No jpeg, png, or webp photos in {folder}", file=sys.stderr)
        raise SystemExit(1)

    header = (
        f"{'file':<28} {'mean':>7} {'std':>7} {'shadow':>7} "
        f"{'high':>7} {'uneven':>7} {'score':>6} {'severity':<8} issues"
    )
    print(header)
    print("-" * len(header))
    for path in paths:
        try:
            image = Image.open(path).convert("RGB")
        except (OSError, UnidentifiedImageError) as error:
            print(f"{path.name:<28} skipped ({error})")
            continue
        result = score_lighting(image)
        metrics = result["metrics"]
        issues = ",".join(result["issues"]) if result["issues"] else "-"
        print(
            f"{path.name:<28} "
            f"{metrics.get('mean_luma', 0):7.2f} "
            f"{metrics.get('std_luma', 0):7.2f} "
            f"{metrics.get('shadow_frac', 0):7.4f} "
            f"{metrics.get('highlight_frac', 0):7.4f} "
            f"{metrics.get('uneven', 0):7.2f} "
            f"{result['score']:6.3f} "
            f"{result['severity']:<8} "
            f"{issues}"
        )


if __name__ == "__main__":
    main()
