"""Lighting gate unit tests."""

from __future__ import annotations

import unittest

import numpy as np
from PIL import Image

from quality.lighting import (
    FAIL_GUIDANCE,
    GOOD_GUIDANCE,
    WARN_GUIDANCE,
    score_lighting,
)


def _solid(value: int, size: int = 128) -> Image.Image:
    return Image.new("RGB", (size, size), (value, value, value))


def _textured(mean: float, std: float, size: int = 128, seed: int = 0) -> Image.Image:
    rng = np.random.default_rng(seed)
    noise = np.clip(rng.normal(mean, std, (size, size)), 0, 255)
    rgb = np.stack([noise, noise, noise], axis=-1).astype(np.uint8)
    return Image.fromarray(rgb)


def _dark_garment_on_grey() -> Image.Image:
    """Navy cloth with weave, filling 70% of a mid-grey frame."""
    rng = np.random.default_rng(3)
    size = 128
    pixels = np.full((size, size, 3), 140, dtype=np.uint8)
    rows = int(size * 0.70)
    weave = rng.normal(0, 7, (rows, size))
    navy = np.stack(
        [
            np.clip(14 + weave, 0, 255),
            np.clip(20 + weave, 0, 255),
            np.clip(42 + weave, 0, 255),
        ],
        axis=-1,
    ).astype(np.uint8)
    pixels[:rows] = navy
    return Image.fromarray(pixels)


def _window_side_light() -> Image.Image:
    rng = np.random.default_rng(4)
    size = 128
    left = np.clip(rng.normal(70, 6, (size, size // 2)), 0, 255)
    right = np.clip(rng.normal(170, 6, (size, size // 2)), 0, 255)
    grey = np.concatenate([left, right], axis=1)
    rgb = np.stack([grey, grey, grey], axis=-1).astype(np.uint8)
    return Image.fromarray(rgb)


def _two_mild_issues() -> Image.Image:
    """Bright mean plus a band of shiny pixels. Both stay at warn."""
    pixels = np.full((128, 128, 3), 218, dtype=np.uint8)
    pixels[:28, :, :] = 250
    return Image.fromarray(pixels)


def _three_mild_issues() -> Image.Image:
    """Dim, some crushed shadows, and a flat-enough frame. Three warns, no fail."""
    rng = np.random.default_rng(5)
    size = 128
    base = np.clip(rng.normal(36, 8, (size, size)), 0, 255)
    # Push a band under luma 25 without dropping the mean below the fail line.
    base[:48, :] = np.clip(rng.normal(18, 3, (48, size)), 0, 255)
    rgb = np.stack([base, base, base], axis=-1).astype(np.uint8)
    return Image.fromarray(rgb)


class LightingTests(unittest.TestCase):
    def test_good_flat_light_is_ok(self) -> None:
        result = score_lighting(_solid(140))
        self.assertTrue(result["ok"])
        self.assertEqual(result["severity"], "good")
        self.assertEqual(result["issues"], [])
        self.assertEqual(result["blocking"], [])
        self.assertEqual(result["warnings"], [])
        self.assertEqual(result["guidance"], GOOD_GUIDANCE)
        self.assertGreater(result["score"], 0.7)

    def test_normal_indoor_with_texture_is_ok(self) -> None:
        result = score_lighting(_textured(50, 35, seed=1))
        self.assertTrue(result["ok"])
        self.assertIn(result["severity"], ("good", "warn"))
        self.assertGreaterEqual(result["metrics"]["mean_luma"], 45)
        self.assertGreater(result["metrics"]["std_luma"], 20)

    def test_dim_but_usable_warns_and_passes(self) -> None:
        result = score_lighting(_textured(35, 18, seed=2))
        self.assertTrue(result["ok"])
        self.assertEqual(result["severity"], "warn")
        self.assertIn("too_dark", result["warnings"])
        self.assertNotIn("too_dark", result["blocking"])
        self.assertGreaterEqual(result["score"], 0.6)
        self.assertLessEqual(result["score"], 0.85)
        self.assertEqual(result["guidance"], WARN_GUIDANCE["too_dark"])

    def test_near_black_fails(self) -> None:
        result = score_lighting(_solid(12))
        self.assertFalse(result["ok"])
        self.assertEqual(result["severity"], "fail")
        self.assertIn("too_dark", result["blocking"])
        self.assertEqual(result["guidance"], FAIL_GUIDANCE["too_dark"])

    def test_blown_out_fails(self) -> None:
        result = score_lighting(_solid(248))
        self.assertFalse(result["ok"])
        self.assertEqual(result["severity"], "fail")
        self.assertIn("too_bright", result["blocking"])
        self.assertEqual(result["guidance"], FAIL_GUIDANCE["too_bright"])

    def test_flat_grey_with_no_detail_fails(self) -> None:
        result = score_lighting(_textured(80, 3, seed=6))
        self.assertFalse(result["ok"])
        self.assertEqual(result["severity"], "fail")
        self.assertIn("low_contrast", result["blocking"])
        self.assertLess(result["metrics"]["std_luma"], 7)
        self.assertEqual(result["guidance"], FAIL_GUIDANCE["low_contrast"])

    def test_dark_garment_with_texture_does_not_fail(self) -> None:
        result = score_lighting(_dark_garment_on_grey())
        self.assertTrue(result["ok"])
        self.assertNotEqual(result["severity"], "fail")
        self.assertGreaterEqual(result["metrics"]["std_luma"], 12)

    def test_window_side_light_warns_but_passes(self) -> None:
        result = score_lighting(_window_side_light())
        self.assertTrue(result["ok"])
        self.assertEqual(result["severity"], "warn")
        self.assertIn("uneven_shadow", result["warnings"])
        self.assertEqual(result["blocking"], [])
        self.assertEqual(result["guidance"], WARN_GUIDANCE["uneven_shadow"])

    def test_two_mild_issues_warn_and_pass(self) -> None:
        result = score_lighting(_two_mild_issues())
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["severity"], "warn")
        self.assertEqual(len(result["warnings"]), 2)
        self.assertEqual(result["blocking"], [])

    def test_three_mild_issues_fail(self) -> None:
        result = score_lighting(_three_mild_issues())
        self.assertFalse(result["ok"], result)
        self.assertEqual(result["severity"], "fail")
        self.assertEqual(result["blocking"], [])
        self.assertGreaterEqual(len(result["warnings"]), 3)

    def test_response_keeps_old_fields_and_adds_severity(self) -> None:
        result = score_lighting(_solid(12))
        for key in ("ok", "score", "issues", "guidance", "metrics"):
            self.assertIn(key, result)
        self.assertEqual(result["severity"], "fail")
        self.assertIsInstance(result["blocking"], list)
        self.assertIsInstance(result["warnings"], list)
        self.assertEqual(result["issues"], result["blocking"] + result["warnings"])
        # One sentence, the fail copy for the top issue, nothing joined on.
        self.assertEqual(result["guidance"], FAIL_GUIDANCE["too_dark"])
        self.assertNotIn("  ", result["guidance"])


if __name__ == "__main__":
    unittest.main()
