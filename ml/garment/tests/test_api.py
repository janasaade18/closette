import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient

from inference.api import create_app
from inference.pipeline import GarmentPipeline
from tests.test_pipeline import FakeClassifier, FakeSegmenter, _mask


class Boom:
    name = "boom"
    model_id = "boom"

    def predict(self, image):
        raise RuntimeError("broken weights")


class ApiTest(unittest.TestCase):
    def setUp(self) -> None:
        pipeline = GarmentPipeline(
            FakeClassifier({"jeans": 0.92, "trousers": 0.04}, embedding=[0.2, 0.4]),
            FakeSegmenter(_mask(6)),
        )
        self.client = TestClient(create_app(pipeline))

    def _png(self, color: tuple[int, int, int] = (150, 140, 130)) -> bytes:
        buffer = io.BytesIO()
        Image.new("RGB", (80, 80), color).save(buffer, format="PNG")
        return buffer.getvalue()

    def test_health_and_taxonomy(self) -> None:
        health = self.client.get("/health")
        self.assertEqual(health.status_code, 200)
        self.assertTrue(health.json()["ok"])
        self.assertIn("cutout", health.json())
        taxonomy = self.client.get("/v1/garments/taxonomy")
        self.assertEqual(taxonomy.json()["version"], 3)
        self.assertIn("jeans", taxonomy.json()["labels"])

    def test_classify_success_shape(self) -> None:
        response = self.client.post(
            "/v1/garments/classify",
            files={"image": ("jeans.png", self._png(), "image/png")},
        )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["status"], "success")
        self.assertEqual(body["category"], "bottoms")
        self.assertEqual(body["subcategory"], "jeans")
        self.assertIsNone(body["embedding"])
        self.assertIsNotNone(body["bbox"])
        self.assertGreaterEqual(body["latency_ms"], 0)

    def test_invalid_uploads(self) -> None:
        text = self.client.post(
            "/v1/garments/classify",
            files={"image": ("notes.txt", b"hello", "text/plain")},
        )
        self.assertEqual(text.status_code, 400)
        self.assertEqual(text.json()["error"], "corrupt")
        empty = self.client.post(
            "/v1/garments/classify",
            files={"image": ("empty.png", b"", "image/png")},
        )
        self.assertEqual(empty.status_code, 400)
        self.assertEqual(empty.json()["status"], "error")

    def test_bad_lighting_never_calls_the_model(self) -> None:
        client = TestClient(create_app(GarmentPipeline(Boom())))
        response = client.post(
            "/v1/garments/classify",
            files={"image": ("dark.png", self._png((10, 20, 30)), "image/png")},
        )
        self.assertEqual(response.status_code, 422)
        body = response.json()
        self.assertEqual(body["error"], "bad_lighting")
        self.assertFalse(body["lighting"]["ok"])
        self.assertIn("too_dark", body["lighting"]["issues"])

    def test_analyze_returns_type_and_appearance_in_one_response(self) -> None:
        from inference.analyze import color_pattern_module

        cp = color_pattern_module()
        with patch.object(cp, "classify_pattern", return_value={"primary": "solid", "confidence": 0.9}), patch.object(
            cp, "classify_texture", return_value={"primary": "denim", "confidence": 0.8}
        ):
            response = self.client.post(
                "/v1/garments/analyze",
                files={"image": ("jeans.png", self._png(), "image/png")},
            )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["subcategory"], "jeans")
        self.assertTrue(body["lighting"]["ok"])
        self.assertNotIn("mask", body)
        self.assertEqual(body["appearance"]["garments"][0]["texture"]["primary"], "denim")

    def test_analyze_bad_lighting_is_422(self) -> None:
        client = TestClient(create_app(GarmentPipeline(Boom())))
        response = client.post(
            "/v1/garments/analyze",
            files={"image": ("dark.png", self._png((10, 20, 30)), "image/png")},
        )
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["error"], "bad_lighting")

    def test_cutout_edit(self) -> None:
        photo = Image.new("RGB", (120, 120), (150, 120, 90))
        photo.paste((170, 20, 35), (30, 30, 90, 90))
        alpha = Image.new("L", (120, 120), 0)
        alpha.paste(255, (30, 30, 90, 90))
        photo.putalpha(alpha)
        buffer = io.BytesIO()
        photo.save(buffer, "WEBP", exact=True)

        def send(strokes, **fields):
            return self.client.post(
                "/v1/garments/cutout-edit",
                files={"source": ("source.webp", buffer.getvalue(), "image/webp")},
                data={"strokes": strokes, **fields},
            )

        opened = send("[]", want="open").json()
        self.assertEqual((opened["width"], opened["height"]), (120, 120))
        self.assertTrue(opened["photo"].startswith("data:image/webp;base64,"))
        self.assertIsNone(send("[]", want="open", has_photo="false").json()["photo"])
        dot = '[{"mode": "erase", "size": 0.1, "smart": false, "points": [[0.5, 0.5]]}]'
        self.assertGreater(send(dot, want="final").json()["changed"], 0)
        self.assertEqual(send("[{}]").status_code, 400)
        everything = '[{"mode": "erase", "size": 0.5, "smart": false, "points": [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]]}]'
        self.assertEqual(send(everything, want="final").status_code, 422)

    def test_model_error_is_500(self) -> None:
        client = TestClient(create_app(GarmentPipeline(Boom())))
        response = client.post(
            "/v1/garments/classify",
            files={"image": ("jeans.png", self._png(), "image/png")},
        )
        self.assertEqual(response.status_code, 500)
        self.assertEqual(response.json()["error"], "model_error")

    def test_correction_is_stored_and_not_marked_for_training(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            self._check_correction(Path(tmp) / "corrections.jsonl")

    def _check_correction(self, destination: Path) -> None:
        with patch("feedback.CORRECTIONS", destination):
            response = self.client.post(
            "/v1/garments/corrections",
            json={
                "image_id": "photo-1",
                "predicted_category": "bottoms",
                "predicted_subcategory": "jeans",
                "corrected_category": "bottoms",
                "corrected_subcategory": "chinos",
                "confidence": 0.4,
                "model_version": "closet-classifier-v1",
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json()["accepted_for_training"])
        self.assertEqual(response.json()["corrected_subcategory"], "chinos")
        rejected = self.client.post(
            "/v1/garments/corrections",
            json={"corrected_category": "footwear", "corrected_subcategory": "shoe"},
        )
        self.assertEqual(rejected.status_code, 400)


if __name__ == "__main__":
    unittest.main()
