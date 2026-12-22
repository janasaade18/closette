"""Save prep for /garments/save: confirmed fields are kept, models aren't rerun."""

import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from inference.pipeline import GarmentPipeline
from inference.validate import load_image
from quality.save_prep import CUTOUT_MAX_SIDE, encode_cutout, prepare_save
from quality.test_compose import FakeMatter
from tests.test_pipeline import FakeClassifier, FakeSegmenter, _mask

KNOWN = {
    "category": "bottoms",
    "subcategory": "jeans",
    "confidence": 0.9,
    "box": [15, 10, 85, 70],
    "color": {"primary": {"name": "navy", "hex": "#1F2A44", "proportion": 0.8}},
    "pattern": {"primary": "solid", "confidence": 0.9},
    "texture": {"primary": "denim", "confidence": 0.8},
}


class CountingSegmenter(FakeSegmenter):
    def __init__(self, localization) -> None:
        super().__init__(localization)
        self.calls = 0

    def segment(self, image):
        self.calls += 1
        return super().segment(image)


def photo() -> Image.Image:
    image = Image.new("RGB", (100, 80), (150, 140, 130))
    image.paste((40, 60, 140), (15, 10, 85, 70))
    return image


class SavePrepTest(unittest.TestCase):
    def setUp(self) -> None:
        matte = np.zeros((80, 100), dtype=np.float32)
        matte[10:70, 15:85] = 1.0
        patcher = patch("quality.garment_cutout.shared_matter", return_value=FakeMatter(matte))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.classifier = FakeClassifier({"jeans": 0.92, "trousers": 0.04})
        self.segmenter = CountingSegmenter(_mask(6))
        self.pipeline = GarmentPipeline(self.classifier, self.segmenter)

    def test_known_fields_are_saved_without_rerunning_the_type_model(self) -> None:
        edited = {**KNOWN, "subcategory": "chinos", "pattern": {"primary": "striped", "confidence": 1.0}}
        prepared = prepare_save(self.pipeline, photo(), known=edited)
        self.assertEqual(prepared.payload["status"], "success")
        garment = prepared.payload["garments"][0]
        self.assertEqual(garment["subcategory"], "chinos")
        self.assertEqual(garment["pattern"]["primary"], "striped")
        self.assertEqual(self.classifier.calls, 0)
        self.assertEqual(self.segmenter.calls, 1)
        self.assertEqual(prepared.cutout.mode, "RGBA")
        self.assertEqual(prepared.payload["cutout_method"], "birefnet-fake")

    def test_a_color_picked_by_name_gets_its_swatch(self) -> None:
        edited = {**KNOWN, "color": {"primary": {"name": "burgundy", "proportion": 0.8}}}
        garment = prepare_save(self.pipeline, photo(), known=edited).payload["garments"][0]
        self.assertEqual(garment["color"]["primary"]["name"], "burgundy")
        self.assertRegex(garment["color"]["primary"]["hex"], r"^#[0-9A-F]{6}$")

    def test_an_edited_color_gets_its_family_and_shade(self) -> None:
        def saved(primary: dict) -> dict:
            edited = {**KNOWN, "color": {"primary": primary}}
            payload = prepare_save(self.pipeline, photo(), known=edited).payload
            return payload["garments"][0]["color"]["primary"]

        self.assertEqual(saved({"name": "burgundy"})["family"], "red")
        lime = saved({"family": "green", "hex": "#CFD846"})
        self.assertEqual((lime["name"], lime["hex"]), ("lime", "#CFD846"))
        self.assertEqual(saved({"family": "green"})["name"], "green")

    def test_without_known_it_classifies_with_one_segformer_pass(self) -> None:
        cp_dir = str(Path(__file__).resolve().parents[1] / "color_pattern")
        sys.path.insert(0, cp_dir)
        import pipeline as cp

        with patch.object(cp, "classify_pattern", return_value={"primary": "solid", "confidence": 0.9}), patch.object(
            cp, "classify_texture", return_value={"primary": "denim", "confidence": 0.8}
        ):
            prepared = prepare_save(self.pipeline, photo())
        self.assertEqual(prepared.payload["garments"][0]["subcategory"], "jeans")
        self.assertGreaterEqual(self.classifier.calls, 1)
        self.assertEqual(self.segmenter.calls, 1)

    def test_bad_lighting_makes_no_cutout(self) -> None:
        prepared = prepare_save(self.pipeline, Image.new("RGB", (100, 80), (10, 20, 30)), known=KNOWN)
        self.assertEqual(prepared.payload["status"], "bad_lighting")
        self.assertIsNone(prepared.cutout)
        self.assertEqual(self.segmenter.calls, 0)


class EncodeCutoutTest(unittest.TestCase):
    def big_cutout(self) -> Image.Image:
        rng = np.random.default_rng(0)
        pixels = rng.integers(0, 255, (2000, 1500, 3), dtype=np.uint8)
        alpha = np.zeros((2000, 1500), dtype=np.uint8)
        alpha[100:1900, 200:1300] = 255
        return Image.fromarray(np.dstack([pixels, alpha]), "RGBA")

    def test_cutouts_are_small_webp_with_transparency(self) -> None:
        data, mime = encode_cutout(self.big_cutout())
        self.assertEqual(mime, "image/webp")
        decoded = Image.open(io.BytesIO(data))
        self.assertEqual(decoded.format, "WEBP")
        self.assertEqual(max(decoded.size), CUTOUT_MAX_SIDE)
        alpha = np.asarray(decoded.convert("RGBA"))[..., 3]
        self.assertLess(alpha[5, 5], 10)
        self.assertGreater(alpha[640, 480], 245)

    def test_png_can_be_kept(self) -> None:
        with patch.dict("os.environ", {"CLOSETTE_CUTOUT_FORMAT": "png"}):
            data, mime = encode_cutout(self.big_cutout())
        self.assertEqual(mime, "image/png")
        self.assertEqual(Image.open(io.BytesIO(data)).size, (1500, 2000))


class OrientationTest(unittest.TestCase):
    def test_phone_rotation_tag_is_applied(self) -> None:
        stored = Image.new("RGB", (400, 300), (120, 120, 120))
        exif = stored.getexif()
        exif[0x0112] = 6  # "rotate 90° clockwise to display", as iPhones write
        buffer = io.BytesIO()
        stored.save(buffer, "JPEG", exif=exif.tobytes())
        self.assertEqual(load_image(buffer.getvalue()).size, (300, 400))


if __name__ == "__main__":
    unittest.main()
