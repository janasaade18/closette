"""Closette's color families and the shades in each one.

A garment color has two levels: a family people shop and filter by (green) and
a shade inside it (lime). color_families.json lists sample colors for every
shade; a color takes the family and shade of the nearest sample in CIELAB. The
first sample of a shade is the swatch shown when there is no photo to read.

The app has a copy of the same table (src/features/closet/utils/colorFamilies.ts)
for pieces saved before families existed. Change both together; the
"golden" test in test_color.py catches a difference.
"""

from __future__ import annotations

import json
from pathlib import Path

FAMILIES: dict[str, dict[str, list[str]]] = json.loads(
    (Path(__file__).with_name("color_families.json")).read_text(encoding="utf-8")
)

FAMILY_NAMES: tuple[str, ...] = tuple(FAMILIES)
SHADE_FAMILY: dict[str, str] = {
    shade: family for family, shades in FAMILIES.items() for shade in shades
}
SWATCHES: dict[str, str] = {
    shade: samples[0] for shades in FAMILIES.values() for shade, samples in shades.items()
}

# Names saved before families existed that are no longer shades themselves.
OLD_NAMES: dict[str, str] = {"sky blue": "light blue"}


def shade_named(name: str | None) -> str | None:
    """The current shade for a name from the app or an older save."""
    key = (name or "").strip().lower()
    key = OLD_NAMES.get(key, key)
    return key if key in SHADE_FAMILY else None
