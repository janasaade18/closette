"""Old SegFormer cutout vs new BiRefNet cutout, side by side, on the closet test set.

    cd ml/garment
    python prefetch.py --birefnet          # once
    python -m quality.compare_cutouts      # writes runs/cutout-compare/

Outputs:
  contact-sheet-<n>.png  photo | old cutout | new cutout | new cutout on navy
                         (the navy column shows halos that a checkerboard hides)
  cutouts/<name>-old.png and cutouts/<name>-new.png
  report.md              method, retake warnings and timing per photo
"""

from __future__ import annotations

import argparse
import csv
import time
from pathlib import Path

from PIL import Image, ImageDraw

from paths import DATASETS, RUNS
from quality.cutout import rgba_cutout
from quality.garment_cutout import build_cutout
from quality.matting import BiRefNetMatter

CELL = 240
LABEL = 22
NAVY = (18, 38, 63)
ROWS_PER_SHEET = 8


def checkerboard(size: tuple[int, int], square: int = 12) -> Image.Image:
    board = Image.new("RGB", size, (235, 235, 235))
    draw = ImageDraw.Draw(board)
    for y in range(0, size[1], square):
        for x in range((y // square) % 2 * square, size[0], square * 2):
            draw.rectangle([x, y, x + square - 1, y + square - 1], fill=(205, 205, 205))
    return board


def cell(image: Image.Image, background: str | tuple[int, int, int]) -> Image.Image:
    canvas = checkerboard((CELL, CELL)) if background == "checker" else Image.new("RGB", (CELL, CELL), background)
    thumb = image.copy()
    thumb.thumbnail((CELL - 12, CELL - 12), Image.Resampling.LANCZOS)
    offset = ((CELL - thumb.width) // 2, (CELL - thumb.height) // 2)
    if thumb.mode == "RGBA":
        canvas.paste(thumb, offset, thumb)
    else:
        canvas.paste(thumb, offset)
    return canvas


def contact_sheet(rows: list[tuple[str, list[Image.Image]]]) -> Image.Image:
    headers = ["photo", "old (SegFormer)", "new (BiRefNet)", "new on navy"]
    width = CELL * len(headers)
    sheet = Image.new("RGB", (width, LABEL + len(rows) * (CELL + LABEL)), "white")
    draw = ImageDraw.Draw(sheet)
    for index, header in enumerate(headers):
        draw.text((index * CELL + 8, 5), header, fill=(0, 0, 0))
    for row_index, (name, cells) in enumerate(rows):
        top = LABEL + row_index * (CELL + LABEL)
        draw.text((8, top + 5), name, fill=(60, 60, 60))
        for column, image in enumerate(cells):
            sheet.paste(image, (column * CELL, top + LABEL))
    return sheet


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--images", type=Path, default=DATASETS / "closet_test" / "images")
    parser.add_argument("--out", type=Path, default=RUNS / "cutout-compare")
    parser.add_argument("--limit", type=int, default=0, help="only the first N photos")
    args = parser.parse_args()

    from inference.localize import SegFormerSegmenter

    matter = BiRefNetMatter()
    if not matter.available:
        raise SystemExit(f"BiRefNet weights are missing in {matter.folder}. Run: python prefetch.py --birefnet")
    segmenter = SegFormerSegmenter()

    photos = sorted(path for path in args.images.iterdir() if path.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"})
    if args.limit:
        photos = photos[: args.limit]
    cutout_dir = args.out / "cutouts"
    cutout_dir.mkdir(parents=True, exist_ok=True)

    report_rows = []
    sheet_rows: list[tuple[str, list[Image.Image]]] = []
    for photo in photos:
        image = Image.open(photo).convert("RGB")
        started = time.perf_counter()
        localization = segmenter.segment(image)
        segformer_ms = (time.perf_counter() - started) * 1000

        mask = localization.mask if localization else None
        box = list(localization.bbox) if localization else None
        started = time.perf_counter()
        old = rgba_cutout(image, mask, box=box)
        old_ms = (time.perf_counter() - started) * 1000 + segformer_ms

        started = time.perf_counter()
        new = build_cutout(
            image,
            garment_mask=mask,
            label_map=localization.label_map if localization else None,
            garment_core=localization.core_mask() if localization else None,
            box=box,
            matter=matter,
        )
        new_ms = (time.perf_counter() - started) * 1000 + segformer_ms

        old.save(cutout_dir / f"{photo.stem}-old.png")
        new.image.save(cutout_dir / f"{photo.stem}-new.png")
        sheet_rows.append(
            (photo.stem, [cell(image, (255, 255, 255)), cell(old, "checker"), cell(new.image, "checker"), cell(new.image, NAVY)])
        )
        report_rows.append(
            {
                "photo": photo.name,
                "method": new.method,
                "warnings": ", ".join(new.warnings) or "none",
                "old_ms": round(old_ms),
                "new_ms": round(new_ms),
            }
        )
        print(f"{photo.name}: {new.method}, warnings: {report_rows[-1]['warnings']}, {round(new_ms)} ms")

    for start in range(0, len(sheet_rows), ROWS_PER_SHEET):
        number = start // ROWS_PER_SHEET + 1
        contact_sheet(sheet_rows[start : start + ROWS_PER_SHEET]).save(args.out / f"contact-sheet-{number}.png")

    with (args.out / "report.csv").open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(report_rows[0].keys()) if report_rows else ["photo"])
        writer.writeheader()
        writer.writerows(report_rows)

    lines = [
        "# Cutout comparison",
        "",
        f"BiRefNet variant: `{matter.model_name}`. Times include SegFormer.",
        "",
        "| Photo | Method | Retake warnings | Old (ms) | New (ms) |",
        "| --- | --- | --- | --- | --- |",
    ]
    lines += [f"| {r['photo']} | {r['method']} | {r['warnings']} | {r['old_ms']} | {r['new_ms']} |" for r in report_rows]
    (args.out / "report.md").write_text("\n".join(lines) + "\n")
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
