"""Color families: one piece of cloth is one color, however it is lit."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))

from color import extract_colors, hex_to_lab, name_color
from palette import FAMILIES, OLD_NAMES, SHADE_FAMILY, SWATCHES, shade_named

GOLDEN = Path(__file__).with_name("color_golden.json")
SIZE = 160


def _rgb(value: str) -> np.ndarray:
    return np.array([int(value[i : i + 2], 16) for i in (1, 3, 5)], dtype=np.float64) / 255


def _photo(albedo: np.ndarray, *, light: np.ndarray | float = 1.0) -> Image.Image:
    """Cloth of this color under this light, with a little camera noise."""
    linear = np.where(albedo <= 0.04045, albedo / 12.92, ((albedo + 0.055) / 1.055) ** 2.4) * light
    srgb = np.where(linear <= 0.0031308, linear * 12.92, 1.055 * linear ** (1 / 2.4) - 0.055)
    noise = np.random.default_rng(1).normal(0, 3, srgb.shape)
    return Image.fromarray(np.clip(srgb * 255 + noise, 0, 255).astype(np.uint8))


def _cloth(value: str) -> np.ndarray:
    return np.broadcast_to(_rgb(value), (SIZE, SIZE, 3))


def _folds() -> np.ndarray:
    """Full light on the ridges, 35% in the folds."""
    wave = np.cos(np.linspace(0, 7 * np.pi, SIZE)) * 0.5 + 0.5
    return (0.35 + 0.65 * wave)[None, :, None]


def _stripes(first: str, second: str) -> np.ndarray:
    row = (np.arange(SIZE) // 10 % 2 == 0)[:, None, None]
    return np.where(row, _rgb(first), _rgb(second)) * np.ones((SIZE, SIZE, 3))


def _families(result: dict) -> list[str]:
    return [result["primary"]["family"], *(item["family"] for item in result["secondary"])]


class TableTests(unittest.TestCase):
    def test_the_main_families_are_there(self) -> None:
        self.assertEqual(
            set(FAMILIES),
            {"white", "black", "grey", "blue", "red", "yellow", "orange", "green",
             "purple", "pink", "beige", "brown"},
        )

    def test_every_sample_belongs_to_its_own_shade(self) -> None:
        for family, shades in FAMILIES.items():
            for shade, samples in shades.items():
                for sample in samples:
                    self.assertEqual(name_color(hex_to_lab(sample)), (family, shade), sample)

    def test_names_saved_before_families_still_work(self) -> None:
        old = ("black white off-white grey charcoal red burgundy pink orange yellow mustard "
               "green olive mint blue navy purple lavender brown tan beige cream").split()
        for name in [*old, *OLD_NAMES]:
            self.assertIn(shade_named(name), SHADE_FAMILY)
        self.assertIsNone(shade_named("multicolor"))

    def test_golden(self) -> None:
        """The app keeps a copy of this file and must agree with every line."""
        for row in json.loads(GOLDEN.read_text(encoding="utf-8")):
            lab = hex_to_lab(row["hex"])
            self.assertEqual(name_color(lab), (row["family"], row["shade"]), row)
            self.assertEqual(name_color(lab, row["asked"])[1], row["asked_shade"], row)


class FamilyTests(unittest.TestCase):
    def test_lime_is_green(self) -> None:
        for value in ("#B4D83C", "#C2E04A", "#A8CC34", "#CFD846"):
            result = extract_colors(_photo(_cloth(value), light=_folds()))
            self.assertEqual(result["primary"]["family"], "green", value)
            self.assertEqual(result["primary"]["name"], "lime", value)
            self.assertEqual(result["secondary"], [], value)

    def test_folds_do_not_add_colors(self) -> None:
        for shade, swatch in SWATCHES.items():
            result = extract_colors(_photo(_cloth(swatch), light=_folds()))
            families = _families(result)
            self.assertEqual(len(families), 1, shade)
            # Charcoal in deep folds is as dark as black cloth in good light.
            allowed = {"grey", "black"} if shade == "charcoal" else {SHADE_FAMILY[shade]}
            self.assertIn(families[0], allowed, shade)
            self.assertFalse(result["is_multicolor"], shade)

    def test_gloss_does_not_add_a_color(self) -> None:
        cloth = _cloth("#B04E1E").copy()
        cloth[:, 70:88] = cloth[:, 70:88] * 0.45 + 0.55
        self.assertEqual(_families(extract_colors(_photo(cloth))), ["orange"])

    def test_real_second_colors_are_kept(self) -> None:
        for first, second in (("navy", "white"), ("black", "white"), ("red", "white"),
                              ("grey", "white"), ("beige", "brown"), ("green", "navy")):
            result = extract_colors(_photo(_stripes(SWATCHES[first], SWATCHES[second])))
            self.assertEqual(
                set(_families(result)), {SHADE_FAMILY[first], SHADE_FAMILY[second]}, (first, second)
            )
            self.assertTrue(result["is_multicolor"])

    def test_shades_of_one_family_are_one_color(self) -> None:
        result = extract_colors(_photo(_stripes(SWATCHES["blue"], SWATCHES["navy"])))
        self.assertEqual(_families(result), ["blue"])

    def test_the_background_at_the_edge_does_not_count(self) -> None:
        canvas = np.ones((SIZE, SIZE, 3))
        canvas[30:130, 30:130] = _rgb(SWATCHES["black"])
        mask = np.zeros((SIZE, SIZE), dtype=bool)
        mask[27:133, 27:133] = True
        self.assertEqual(_families(extract_colors(_photo(canvas), mask=mask)), ["black"])


if __name__ == "__main__":
    unittest.main()
