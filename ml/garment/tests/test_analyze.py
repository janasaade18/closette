"""One-request analyze: lighting, type and appearance together (no FastAPI needed)."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from inference.analyze import BadLighting, analyze_photo, color_pattern_module
from inference.pipeline import GarmentPipeline
from tests.test_pipeline import FakeClassifier, FakeSegmenter, _mask

PATTERN = {"primary": "solid", "confidence": 0.9}
TEXTURE = {"primary": "denim", "confidence": 0.8}


class Boom:
    name = "boom"
    model_id = "boom"

    def predict(self, image):
        raise AssertionError("the type model must not run on a badly lit photo")


def lit_photo() -> Image.Image:
    photo = Image.new("RGB", (100, 80), (150, 140, 130))
    photo.paste((40, 60, 140), (15, 10, 85, 70))
    return photo


class AnalyzeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.cp = color_pattern_module()
        self.masks = []

        def pattern(image, *, box=None, mask=None):
            self.masks.append(mask)
            return PATTERN

        patches = [
            patch.object(self.cp, "classify_pattern", side_effect=pattern),
            patch.object(self.cp, "classify_texture", return_value=TEXTURE),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        self.pipeline = GarmentPipeline(
            FakeClassifier({"jeans": 0.92, "trousers": 0.04}),
            FakeSegmenter(_mask(6)),
        )

    def test_type_and_appearance_come_back_together(self) -> None:
        result = analyze_photo(self.pipeline, lit_photo())
        self.assertEqual(result["subcategory"], "jeans")
        self.assertTrue(result["lighting"]["ok"])
        appearance = result["appearance"]
        self.assertEqual(appearance["status"], "success")
        self.assertEqual(len(appearance["garments"]), 1)
        garment = appearance["garments"][0]
        self.assertEqual(garment["type"], "jeans")
        self.assertEqual(garment["box"], [float(value) for value in result["bbox"]])
        self.assertEqual(garment["pattern"], PATTERN)
        self.assertEqual(garment["texture"], TEXTURE)
        self.assertIsNotNone(garment["color"])
        self.assertIn("total", result["timing_ms"])
        self.assertEqual(result["image_size"], [100, 80])

    def test_appearance_uses_the_segformer_mask(self) -> None:
        analyze_photo(self.pipeline, lit_photo())
        self.assertIsNotNone(self.masks[0])
        self.assertEqual(self.masks[0].shape, (80, 100))

    def test_mask_is_not_sent_to_the_phone(self) -> None:
        self.assertNotIn("mask", analyze_photo(self.pipeline, lit_photo()))

    def test_bad_lighting_stops_before_the_model(self) -> None:
        with self.assertRaises(BadLighting) as caught:
            analyze_photo(GarmentPipeline(Boom()), Image.new("RGB", (100, 80), (10, 20, 30)))
        self.assertIn("too_dark", caught.exception.lighting["issues"])

    def test_appearance_failure_keeps_the_type(self) -> None:
        with patch.object(self.cp, "classify_texture", side_effect=RuntimeError("texture weights broken")):
            result = analyze_photo(self.pipeline, lit_photo())
        self.assertEqual(result["subcategory"], "jeans")
        self.assertEqual(result["appearance"]["status"], "failed")
        self.assertIn("texture weights broken", result["appearance"]["error"])


if __name__ == "__main__":
    unittest.main()
