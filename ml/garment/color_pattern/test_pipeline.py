import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageDraw

from clip_fallback import _adaptive_patch_weight
from color import extract_colors
from crop_utils import extract_interior_fabric_patch, has_multiple_color_blocks
from palette import COLOR_NAMES
from pattern import PATTERN_LABELS, classify_gabor, classify_pattern
from pipeline import analyze, classify_photo, _mask_array
from texture import classify_texture


def _canvas(color: tuple[int, int, int], size: int = 160) -> Image.Image:
    return Image.new("RGB", (size, size), color)


def _stripes() -> Image.Image:
    image = _canvas((20, 32, 90))
    draw = ImageDraw.Draw(image)
    for y in range(0, 160, 16):
        draw.rectangle((0, y, 159, y + 7), fill=(245, 245, 240))
    return image


def _checks() -> Image.Image:
    image = Image.new("RGB", (160, 160), (245, 245, 240))
    draw = ImageDraw.Draw(image)
    for y in range(0, 160, 20):
        for x in range(0, 160, 20):
            if ((x // 20) + (y // 20)) % 2 == 0:
                draw.rectangle((x, y, x + 19, y + 19), fill=(20, 32, 90))
    return image


def _dots() -> Image.Image:
    image = _canvas((245, 245, 240))
    draw = ImageDraw.Draw(image)
    for y in range(16, 150, 28):
        for x in range(16, 150, 28):
            draw.ellipse((x, y, x + 10, y + 10), fill=(20, 32, 90))
    return image


def _blocks() -> Image.Image:
    image = Image.new("RGB", (160, 160))
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, 79, 159), fill=(28, 42, 92))
    draw.rectangle((80, 0, 159, 159), fill=(245, 236, 210))
    return image


def _shadowed(base: tuple[int, int, int]) -> Image.Image:
    image = _canvas(base)
    pixels = np.asarray(image, dtype=np.float32)
    gradient = np.linspace(0.55, 1.0, 160, dtype=np.float32)[:, None, None]
    shaded = np.clip(pixels * gradient, 0, 255).astype(np.uint8)
    return Image.fromarray(shaded)


class ColorTests(unittest.TestCase):
    def test_names_cover_the_required_palette(self) -> None:
        required = {
            "black",
            "white",
            "off-white",
            "grey",
            "charcoal",
            "red",
            "burgundy",
            "pink",
            "orange",
            "yellow",
            "mustard",
            "green",
            "olive",
            "mint",
            "blue",
            "navy",
            "sky blue",
            "purple",
            "lavender",
            "brown",
            "tan",
            "beige",
            "cream",
            "multicolor",
        }
        self.assertEqual(required, set(COLOR_NAMES))

    def test_solid_navy_is_primary_and_normalized(self) -> None:
        result = extract_colors(_shadowed((28, 42, 92)), k=6)
        self.assertEqual(result["primary"]["name"], "navy")
        self.assertTrue(result["primary"]["hex"].startswith("#"))
        total = result["primary"]["proportion"] + sum(
            item["proportion"] for item in result["secondary"]
        )
        self.assertAlmostEqual(total, 1.0, places=2)
        self.assertFalse(result["is_multicolor"])

    def test_two_blocks_are_multicolor(self) -> None:
        result = extract_colors(_blocks(), k=6)
        names = {result["primary"]["name"], *(item["name"] for item in result["secondary"])}
        self.assertIn("navy", names)
        self.assertTrue(result["is_multicolor"])
        self.assertGreaterEqual(len(result["secondary"]), 1)

    def test_box_ignores_background(self) -> None:
        image = _canvas((250, 250, 250), 200)
        draw = ImageDraw.Draw(image)
        draw.rectangle((40, 40, 160, 160), fill=(196, 36, 42))
        result = extract_colors(image, box=[40, 40, 160, 160], k=5)
        self.assertEqual(result["primary"]["name"], "red")


class PatternTests(unittest.TestCase):
    def test_labels_match_taxonomy(self) -> None:
        self.assertIn("unknown", PATTERN_LABELS)
        self.assertIn("polka_dot", PATTERN_LABELS)

    def test_solid_stripes_checks_dots_blocks(self) -> None:
        cases = {
            "solid": _canvas((28, 42, 92)),
            "striped": _stripes(),
            "checked": _checks(),
            "polka_dot": _dots(),
            "color_block": _blocks(),
        }
        for expected, image in cases.items():
            with self.subTest(expected=expected):
                result = classify_gabor(image)
                self.assertEqual(result["primary"], expected)
                self.assertGreaterEqual(result["confidence"], 0.55)

    def test_noise_without_structure_is_unknown(self) -> None:
        rng = np.random.default_rng(1)
        noise = rng.integers(0, 255, (160, 160, 3), dtype=np.uint8)
        result = classify_gabor(Image.fromarray(noise))
        self.assertEqual(result["primary"], "unknown")
        self.assertEqual(result["path"], "gabor")
        self.assertEqual(result["crop"], "unmasked")

    def test_mostly_background_crop_does_not_return_confident_pattern(self) -> None:
        # Busy striped background with a tiny garment occupying only 4% of the box.
        image = _stripes()
        ImageDraw.Draw(image).rectangle((64, 64, 95, 95), fill=(28, 42, 92))
        mask = np.zeros((160, 160), dtype=bool)
        mask[64:96, 64:96] = True

        pattern_result = classify_pattern(image, box=[0, 0, 160, 160], mask=mask)
        self.assertEqual(pattern_result["primary"], "unknown")
        self.assertLess(pattern_result["confidence"], 0.55)
        self.assertEqual(pattern_result["path"], "background_guard")
        self.assertEqual(pattern_result["crop"], "masked")
        self.assertLess(pattern_result["foreground_ratio"], 0.15)

        gabor_result = classify_gabor(image, box=[0, 0, 160, 160], mask=mask)
        self.assertEqual(gabor_result["primary"], "unknown")
        self.assertEqual(gabor_result["path"], "background_guard")

    def test_masked_solid_garment_on_striped_background_is_not_striped(self) -> None:
        image = _stripes()
        ImageDraw.Draw(image).rectangle((30, 30, 130, 130), fill=(28, 42, 92))
        mask = np.zeros((160, 160), dtype=bool)
        mask[30:130, 30:130] = True

        result = classify_pattern(image, box=[0, 0, 160, 160], mask=mask)
        self.assertNotIn(result["primary"], ("striped", "plaid", "checked", "floral"))
        self.assertEqual(result["crop"], "masked")
        self.assertIn(result["path"], ("mobilenet", "fashionclip", "gabor"))

    def test_gabor_fallback_logs_path_when_models_missing(self) -> None:
        with (
            patch("pattern._classify_finetuned_crop", return_value=None),
            patch("clip_fallback.classify_pattern_clip", return_value=None),
        ):
            result = classify_pattern(_stripes())
        self.assertEqual(result["primary"], "striped")
        self.assertEqual(result["path"], "gabor")
        self.assertEqual(result["crop"], "unmasked")

    def test_color_block_guard_distinguishes_solid_with_zipper_from_true_panels(self) -> None:
        solid_zipper = _canvas((35, 55, 90), 160)
        ImageDraw.Draw(solid_zipper).rectangle((78, 0, 82, 159), fill=(210, 210, 210))
        mask = np.ones((160, 160), dtype=bool)
        self.assertFalse(has_multiple_color_blocks(solid_zipper, mask))

        two_panel = _canvas((35, 55, 90), 160)
        ImageDraw.Draw(two_panel).rectangle((80, 0, 159, 159), fill=(210, 45, 50))
        self.assertTrue(has_multiple_color_blocks(two_panel, mask))

    def test_interior_fabric_patch_and_adaptive_weight(self) -> None:
        image = _canvas((200, 200, 200), 160)
        ImageDraw.Draw(image).rectangle((20, 20, 140, 140), fill=(30, 80, 120))
        mask = np.zeros((160, 160), dtype=bool)
        mask[20:140, 20:140] = True
        patch = extract_interior_fabric_patch(image, mask)
        self.assertIsNotNone(patch)
        self.assertGreaterEqual(min(patch.size), 60)
        self.assertAlmostEqual(_adaptive_patch_weight(None), 0.0)
        self.assertLess(_adaptive_patch_weight(Image.new("RGB", (24, 24))), _adaptive_patch_weight(Image.new("RGB", (120, 120))))

    def test_texture_mobilenet_does_not_override_clip_abstention(self) -> None:
        image = _canvas((90, 95, 100), 160)
        abstain = {
            "primary": "unknown",
            "confidence": 0.22,
            "top_label": "cotton",
            "second_label": "other",
            "second_confidence": 0.20,
            "margin": 0.02,
        }
        wrong_cnn = {"primary": "silk", "confidence": 0.85, "margin": 0.45}
        with (
            patch("clip_fallback.classify_texture_clip", return_value=abstain),
            patch("texture._classify_mobilenet", return_value=wrong_cnn),
        ):
            result = classify_texture(image)
        self.assertEqual(result["primary"], "unknown")
        self.assertEqual(result["path"], "fashionclip")


class PipelineTests(unittest.TestCase):
    def test_json_shape_uses_classifier_box(self) -> None:
        image = _canvas((250, 250, 250), 200)
        ImageDraw.Draw(image).rectangle((30, 20, 170, 180), fill=(28, 42, 92))
        payload = analyze(
            image,
            [{"type": "t-shirt", "confidence": 0.91, "box": [30, 20, 170, 180]}],
        )
        self.assertEqual(payload["status"], "success")
        self.assertEqual(payload["model_version"], "color-pattern-v1")
        self.assertEqual(payload["color"]["primary"]["name"], "navy")
        self.assertIn(payload["pattern"]["primary"], PATTERN_LABELS)
        self.assertIn(classify_pattern(image)["primary"], PATTERN_LABELS)
        self.assertIn("confidence", payload["pattern"])
        self.assertIn("path", payload["pattern"])
        self.assertIn("crop", payload["pattern"])
        self.assertIn(
            payload["texture"]["primary"],
            (
                "denim",
                "cotton",
                "leather",
                "fur",
                "knit",
                "chiffon",
                "silk",
                "other",
                "unknown",
            ),
        )
        self.assertIn("confidence", payload["texture"])
        self.assertIn("path", payload["texture"])
        self.assertIn("crop", payload["texture"])

    def test_each_garment_includes_type_color_pattern_and_texture(self) -> None:
        image = _canvas((250, 250, 250), 220)
        draw = ImageDraw.Draw(image)
        draw.rectangle((10, 10, 100, 80), fill=(28, 42, 92))
        draw.rectangle((110, 100, 200, 200), fill=(180, 30, 40))
        payload = classify_photo(
            image,
            [
                {
                    "group": "top",
                    "type": "t-shirt",
                    "confidence": 0.91,
                    "box": [10, 10, 100, 80],
                },
                {
                    "group": "bottom",
                    "type": "jeans",
                    "confidence": 0.8,
                    "box": [110, 100, 200, 200],
                },
            ],
        )
        self.assertEqual(payload["status"], "success")
        self.assertEqual(payload["model_version"], "color-pattern-v1")
        self.assertEqual(
            [item["type"] for item in payload["garments"]],
            ["t-shirt", "jeans"],
        )
        self.assertEqual(payload["garments"][0]["color"]["primary"]["name"], "navy")
        self.assertEqual(payload["garments"][1]["color"]["primary"]["name"], "red")
        for item in payload["garments"]:
            self.assertIn(item["pattern"]["primary"], PATTERN_LABELS)
            self.assertIn("primary", item["texture"])

    def test_type_label_and_color_are_one_garment(self) -> None:
        image = _canvas((250, 250, 250), 220)
        ImageDraw.Draw(image).rectangle((10, 10, 100, 80), fill=(28, 42, 92))
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as handle:
            path = Path(handle.name)
        typed = {
            "status": "success",
            "category": "tops",
            "subcategory": "t-shirt",
            "confidence": 0.91,
            "bbox": [10, 10, 100, 80],
            "mask": None,
            "reason": None,
            "model_version": "closet-classifier-v1",
        }
        try:
            image.save(path, "JPEG")
            with patch("pipeline._from_type_model", return_value=typed):
                payload = classify_photo(path)
        finally:
            path.unlink(missing_ok=True)
        self.assertEqual(payload["status"], "success")
        self.assertEqual(payload["type_model_version"], "closet-classifier-v1")
        self.assertEqual(payload["garments"][0]["type"], "t-shirt")
        self.assertEqual(payload["garments"][0]["group"], "tops")
        self.assertEqual(payload["garments"][0]["color"]["primary"]["name"], "navy")
        self.assertIn(payload["garments"][0]["pattern"]["primary"], PATTERN_LABELS)
        self.assertIn("primary", payload["garments"][0]["texture"])

    def test_rle_mask_covers_the_foreground(self) -> None:
        mask = _mask_array(
            {
                "encoding": "rle-row-major",
                "start_value": 0,
                "width": 2,
                "height": 2,
                "source_width": 4,
                "source_height": 4,
                "counts": [0, 4],
            }
        )
        self.assertEqual(mask.shape, (4, 4))
        self.assertTrue(bool(mask.all()))

    def test_type_model_failure_is_reported(self) -> None:
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as handle:
            path = Path(handle.name)
        try:
            _canvas((28, 42, 92), 32).save(path, "JPEG")
            with patch(
                "pipeline._from_type_model",
                side_effect=ImportError("transformers is required to classify garments"),
            ):
                payload = classify_photo(path)
        finally:
            path.unlink(missing_ok=True)
        self.assertEqual(payload["status"], "failed")
        self.assertEqual(payload["garments"], [])
        self.assertIn("transformers", payload["error"])

    def test_bad_image_does_not_invent_a_label(self) -> None:
        payload = analyze("missing-garment.jpg")
        self.assertEqual(payload["status"], "failed")
        self.assertEqual(payload["pattern"]["primary"], "unknown")
        self.assertEqual(payload["texture"]["primary"], "unknown")


if __name__ == "__main__":
    unittest.main()
