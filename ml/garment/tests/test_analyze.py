"""One-request analyze: lighting, type and appearance together (no FastAPI needed)."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from inference.analyze import BadLighting, analyze_photo, color_pattern_module
from inference.classify import Scores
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


def unlit_photo() -> Image.Image:
    """A bright screen in a dark room."""
    photo = Image.new("RGB", (100, 80), (6, 6, 8))
    photo.paste((120, 130, 150), (40, 30, 60, 42))
    return photo


def unlit_pipeline(known: float, thing: float, foreground: float) -> GarmentPipeline:
    localization = _mask(4)
    localization.foreground = np.full((40, 40), foreground, dtype=np.float32)

    class Classifier(FakeClassifier):
        def predict(self, image):
            return Scores({"boots": known, "sandals": 0.1}, None, self.name, self.model_id, None, thing)

    return GarmentPipeline(Classifier({}), FakeSegmenter(localization))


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

    def test_a_laptop_in_the_dark_is_refused_for_being_a_laptop(self) -> None:
        for known, thing, foreground, reason in (
            (0.3, 0.8, 0.98, "not_clothing"),
            (0.9, 0.8, 0.98, "not_clothing"),
            (0.3, 0.1, 0.45, "no_garment"),
        ):
            result = analyze_photo(unlit_pipeline(known, thing, foreground), unlit_photo())
            self.assertFalse(result["lighting"]["ok"])
            self.assertEqual((result["status"], result["reason"]), ("unclear", reason))
            self.assertIsNone(result["subcategory"])
            self.assertEqual(result["appearance"]["garments"], [])

    def test_clothing_in_the_dark_still_asks_for_light(self) -> None:
        for known, thing, foreground in ((0.7, 0.1, 0.45), (0.3, 0.1, 0.98)):
            with self.assertRaises(BadLighting):
                analyze_photo(unlit_pipeline(known, thing, foreground), unlit_photo())

    def test_an_accessory_in_the_dark_still_asks_for_light(self) -> None:
        pipeline = GarmentPipeline(FakeClassifier({"bag": 0.3}), FakeSegmenter(None))
        with patch("inference.pipeline.find_plain_item", return_value=_mask(16)):
            with self.assertRaises(BadLighting):
                analyze_photo(pipeline, unlit_photo())
        with patch("inference.pipeline.find_plain_item", return_value=None):
            self.assertEqual(analyze_photo(pipeline, unlit_photo())["reason"], "no_garment")

    def test_appearance_failure_keeps_the_type(self) -> None:
        with patch.object(self.cp, "classify_texture", side_effect=RuntimeError("texture weights broken")):
            result = analyze_photo(self.pipeline, lit_photo())
        self.assertEqual(result["subcategory"], "jeans")
        self.assertEqual(result["appearance"]["status"], "failed")
        self.assertIn("texture weights broken", result["appearance"]["error"])


if __name__ == "__main__":
    unittest.main()
