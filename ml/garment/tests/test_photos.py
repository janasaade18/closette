"""One photo is worked on once: repeats wait, and Save finds the cutout ready."""

import base64
import io
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from inference import photos as module
from inference.analyze import BadLighting, color_pattern_module
from inference.photos import PhotoExpired, Photos
from inference.pipeline import GarmentPipeline
from quality.test_compose import FakeMatter
from tests.test_pipeline import FakeClassifier, FakeSegmenter, _mask
from tests.test_save_prep import KNOWN, photo

LOOK = {"primary": "solid", "confidence": 0.9}


def jpeg(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=95)
    return buffer.getvalue()


class CountingMatter(FakeMatter):
    calls = 0

    def predict(self, image):
        self.calls += 1
        return super().predict(image)


class PhotosTest(unittest.TestCase):
    def setUp(self) -> None:
        matte = np.zeros((80, 100), dtype=np.float32)
        matte[10:70, 15:85] = 1.0
        self.matter = CountingMatter(matte)
        cp = color_pattern_module()
        for item in (
            patch("quality.garment_cutout.shared_matter", return_value=self.matter),
            patch.object(cp, "classify_pattern", return_value=LOOK),
            patch.object(cp, "classify_texture", return_value=LOOK),
        ):
            item.start()
            self.addCleanup(item.stop)
        self.pipeline = GarmentPipeline(FakeClassifier({"jeans": 0.92}), FakeSegmenter(_mask(6)))
        self.photos = Photos(lambda: self.pipeline)
        self.data = jpeg(photo())

    def test_save_uses_the_cutout_made_while_the_user_was_reading(self) -> None:
        result = self.photos.analyze(self.photos.add(self.data)).result(20)
        self.assertEqual(result["subcategory"], "jeans")
        edited = {**KNOWN, "subcategory": "chinos", "pattern": {"primary": "striped", "confidence": 1.0}}
        saved = self.photos.save_prep(self.photos.get(result["photo_id"]), edited)
        self.assertEqual(self.matter.calls, 1)
        self.assertEqual(saved["status"], "success")
        self.assertEqual(saved["garments"][0]["subcategory"], "chinos")
        self.assertEqual(saved["garments"][0]["pattern"]["primary"], "striped")
        self.assertEqual(saved["cutout_mime"], "image/webp")
        cutout = Image.open(io.BytesIO(base64.b64decode(saved["cutout_base64"])))
        self.assertEqual(cutout.mode, "RGBA")
        # Shoes are cut out differently, so that one is made again.
        self.photos.save_prep(self.photos.get(result["photo_id"]), {**KNOWN, "category": "footwear", "subcategory": "boots"})
        self.assertGreater(self.matter.calls, 1)

    def test_the_same_photo_sent_twice_is_read_once(self) -> None:
        calls, go = [], threading.Event()

        def slow(*args, **kwargs):
            calls.append(1)
            go.wait(5)
            return {"subcategory": None}

        with patch.object(module, "analyze_photo", side_effect=slow):
            first = self.photos.analyze(self.photos.add(self.data))
            second = self.photos.analyze(self.photos.add(self.data))
            go.set()
            self.assertEqual(first.result(5), second.result(5))
        self.assertEqual(len(calls), 1)

    def test_a_crash_is_tried_again_but_a_dark_photo_is_not(self) -> None:
        item = self.photos.add(self.data)
        for error, tries in ((RuntimeError("no memory"), 2), (BadLighting({"guidance": "dark"}), 1)):
            item.analysis = None
            with patch.object(module, "analyze_photo", side_effect=error) as read:
                for _ in range(2):
                    with self.assertRaises(type(error)):
                        self.photos.analyze(item).result(5)
                self.assertEqual(read.call_count, tries)

    def test_old_photos_are_forgotten(self) -> None:
        first = self.photos.add(self.data)
        for shade in range(module.KEEP_PHOTOS):
            self.photos.add(jpeg(Image.new("RGB", (64, 64), (shade * 9, 40, 40))))
        with self.assertRaises(PhotoExpired):
            self.photos.get(first.id)
        with self.assertRaises(PhotoExpired):
            self.photos.get("nothing")


if __name__ == "__main__":
    unittest.main()
