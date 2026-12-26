"""Phone photos have 12 million pixels. No step may get slow because of that."""

import io
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "color_pattern")]

import color
from inference.analyze import analyze_photo, color_pattern_module
from inference.localize import localization_from_label_map
from inference.pipeline import GarmentPipeline
from inference.validate import PHOTO_MAX_SIDE, load_image
from tests.test_pipeline import FakeClassifier, FakeSegmenter

PHONE = (3024, 4032)


class SpeedTest(unittest.TestCase):
    def test_trimming_the_edge_gives_what_pillow_gives(self) -> None:
        rng = np.random.default_rng(3)
        for height, width in ((90, 60), (61, 200), (240, 180)):
            solid = np.zeros((height, width), dtype=bool)
            solid[4:-3, 2:-9] = True
            solid[rng.integers(0, height, 6), rng.integers(0, width, 6)] = False
            for radius in (1, 2, 5):
                pillow = Image.fromarray(solid.astype(np.uint8) * 255).filter(
                    ImageFilter.MinFilter(radius * 2 + 1)
                )
                np.testing.assert_array_equal(color._erode(solid, radius), np.asarray(pillow) > 0)

    def test_a_full_size_phone_photo_is_quick(self) -> None:
        rng = np.random.default_rng(1)
        pixels = np.full((PHONE[1], PHONE[0], 3), 170, dtype=np.uint8)
        pixels[400:3600, 500:2500] = (40, 60, 140)
        pixels = pixels + rng.integers(0, 6, pixels.shape, dtype=np.uint8)
        labels = np.zeros(pixels.shape[:2], dtype=np.uint8)
        labels[400:3600, 500:2500] = 6
        found = localization_from_label_map(labels, min_area_ratio=0.02)
        pipeline = GarmentPipeline(FakeClassifier({"jeans": 0.92}), FakeSegmenter(found))
        cp = color_pattern_module()
        answer = {"primary": "solid", "confidence": 0.9}
        # The models are not measured here: they never see more than 1024 px.
        with patch.object(cp, "classify_pattern", return_value=answer), patch.object(
            cp, "classify_texture", return_value=answer
        ):
            started = time.perf_counter()
            result = analyze_photo(pipeline, Image.fromarray(pixels))
            seconds = time.perf_counter() - started
        self.assertEqual(result["appearance"]["garments"][0]["color"]["primary"]["family"], "blue")
        self.assertLess(seconds, 10)  # About 1 s on a laptop. It once took 99.

    def test_big_photos_are_shrunk_on_the_way_in(self) -> None:
        def jpeg(size, rotated=False):
            buffer = io.BytesIO()
            exif = Image.Exif()
            if rotated:
                exif[0x0112] = 6
            Image.new("RGB", size, (90, 90, 90)).save(buffer, "JPEG", exif=exif)
            return buffer.getvalue()

        self.assertEqual(load_image(jpeg(PHONE), max_side=PHOTO_MAX_SIDE).size, (1536, 2048))
        self.assertEqual(load_image(jpeg((4032, 3024), True), max_side=PHOTO_MAX_SIDE).size, (1536, 2048))
        self.assertEqual(load_image(jpeg((900, 1200)), max_side=PHOTO_MAX_SIDE).size, (900, 1200))
        self.assertEqual(load_image(jpeg(PHONE)).size, PHONE)


if __name__ == "__main__":
    unittest.main()
