"""Jewelry and other items lying alone, which SegFormer has no label for."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from inference.classify import Scores
from inference.localize import Localization
from inference.pipeline import GarmentPipeline
from inference.plain_item import find_plain_item
from quality.save_prep import prepare_save
from quality.test_compose import FakeMatter
from tests.test_pipeline import FakeClassifier, FakeSegmenter

SIZE = (900, 1200)
GOLD = (196, 150, 60)
PHOTOS = Path(__file__).resolve().parents[1] / "datasets" / "closet_test" / "images"


def table(color=(236, 233, 228)) -> Image.Image:
    noise = np.random.default_rng(3).normal(0, 3, (SIZE[1], SIZE[0], 3))
    light = np.linspace(8, -8, SIZE[1])[:, None, None]
    return Image.fromarray(np.clip(np.array(color) + light + noise, 0, 255).astype(np.uint8))


def earrings() -> Image.Image:
    image = table()
    draw = ImageDraw.Draw(image)
    for x in (320, 540):
        draw.ellipse((x, 540, x + 70, 620), outline=GOLD, width=12)
    return image.filter(ImageFilter.GaussianBlur(1))


def necklace() -> Image.Image:
    image = table()
    draw = ImageDraw.Draw(image)
    draw.arc((250, 200, 650, 900), 20, 160, fill=GOLD, width=5)
    draw.ellipse((425, 880, 475, 940), fill=GOLD)
    return image


class FindPlainItemTest(unittest.TestCase):
    def assertBox(self, found, expected, slack=22):
        self.assertIsNotNone(found)
        for got, want in zip(found.bbox, expected):
            self.assertLessEqual(abs(got - want), slack, (found.bbox, expected))

    def test_a_pair_of_earrings_gets_one_box_around_both(self) -> None:
        found = find_plain_item(earrings())
        self.assertBox(found, (320, 540, 610, 620))
        self.assertEqual(found.mask.shape, (SIZE[1], SIZE[0]))
        self.assertTrue(found.mask[545, 355] and found.mask[545, 575])
        self.assertIsNone(found.coarse_label)

    def test_a_thin_chain_is_one_item(self) -> None:
        self.assertBox(find_plain_item(necklace()), (262, 670, 640, 940), slack=30)

    def test_an_empty_table_or_a_busy_background_gives_nothing(self) -> None:
        self.assertIsNone(find_plain_item(table()))
        busy = np.random.default_rng(1).integers(0, 255, (60, 45, 3), dtype=np.uint8)
        self.assertIsNone(find_plain_item(Image.fromarray(busy).resize(SIZE)))

    def test_something_running_out_of_the_photo_gives_nothing(self) -> None:
        image = table()
        ImageDraw.Draw(image).rectangle((0, 0, 500, SIZE[1]), fill=(30, 40, 80))
        self.assertIsNone(find_plain_item(image))

    def test_real_accessory_photos(self) -> None:
        for name in ("black-belt.jpg", "baseball-cap.jpg"):
            with Image.open(PHOTOS / name) as photo:
                found = find_plain_item(photo)
                self.assertIsNotNone(found, name)
                x1, y1, x2, y2 = found.bbox
                self.assertGreater((x2 - x1) * (y2 - y1) / (photo.width * photo.height), 0.1, name)


class Unlabelled(FakeClassifier):
    """A photo that looks more like a ring than like any label."""

    def predict(self, image):
        scores = super().predict(image)
        return Scores(scores.by_label, scores.embedding, scores.model_name, scores.model_id, "ring")


class PlainItemPipelineTest(unittest.TestCase):
    def predict(self, classifier, image=None):
        return GarmentPipeline(classifier, FakeSegmenter(None)).predict_image(image or earrings())

    def test_earrings_segformer_cannot_see_are_named(self) -> None:
        result = self.predict(FakeClassifier({"earrings": 0.8, "necklace": 0.1}))
        self.assertEqual((result["status"], result["category"], result["subcategory"]), ("success", "accessories", "earrings"))
        self.assertEqual(len(result["bbox"]), 4)

    def test_necklace_or_earrings_asks_when_it_is_close(self) -> None:
        result = self.predict(FakeClassifier({"earrings": 0.45, "necklace": 0.42}))
        self.assertEqual((result["status"], result["reason"]), ("review", "ambiguous_pair"))

    def test_an_object_that_is_not_an_accessory_is_still_refused(self) -> None:
        result = self.predict(FakeClassifier({"t-shirt": 0.9}))
        self.assertEqual((result["status"], result["reason"]), ("unclear", "no_garment"))

    def test_a_bag_on_a_wooden_table_asks_to_confirm(self) -> None:
        busy = Image.fromarray(np.random.default_rng(1).integers(0, 255, (60, 45, 3), dtype=np.uint8)).resize(SIZE)
        sure = self.predict(FakeClassifier({"bag": 0.8}), busy)
        self.assertEqual((sure["status"], sure["subcategory"], sure["bbox"]), ("review", "bag", [0, 0, *SIZE]))
        unsure = self.predict(FakeClassifier({"bag": 0.4}), busy)
        self.assertEqual((unsure["status"], unsure["reason"]), ("unclear", "no_garment"))
        shirt = self.predict(FakeClassifier({"t-shirt": 0.9}), busy)
        self.assertEqual(shirt["status"], "unclear")

    def test_a_ring_is_never_called_earrings(self) -> None:
        result = self.predict(Unlabelled({"earrings": 0.9}))
        self.assertEqual((result["status"], result["reason"], result["subcategory"]), ("unclear", "not_supported", None))

    def test_a_ring_on_someone_in_a_dress_does_not_hide_the_dress(self) -> None:
        mask = np.zeros((SIZE[1], SIZE[0]), dtype=bool)
        mask[200:1000, 200:700] = True
        worn = Localization((200, 200, 700, 1000), mask, "Dress", {"one-piece"})
        result = GarmentPipeline(Unlabelled({"dress": 0.9}), FakeSegmenter(worn)).predict_image(table())
        self.assertEqual((result["status"], result["subcategory"]), ("success", "dress"))

    def test_both_earrings_stay_when_segformer_labels_only_one(self) -> None:
        photo = earrings()
        matte = np.zeros((SIZE[1], SIZE[0]), dtype=np.float32)
        matte[540:620, 320:390] = matte[540:620, 540:610] = 1.0
        one = np.zeros((SIZE[1], SIZE[0]), dtype=bool)
        one[540:620, 320:390] = True
        label_map = np.where(one, 16, 0).astype(np.uint8)
        guess = Localization((320, 540, 390, 620), one, "Bag", {"accessories"}, label_map)
        pipeline = GarmentPipeline(FakeClassifier({"earrings": 0.9}), FakeSegmenter(guess))
        known = {"category": "accessories", "subcategory": "earrings", "confidence": 0.9, "box": [320, 540, 390, 620]}
        with patch("quality.garment_cutout.shared_matter", return_value=FakeMatter(matte)):
            saved = prepare_save(pipeline, photo, known=known)
        self.assertEqual(saved.payload["status"], "success")
        self.assertGreater(saved.cutout.width, 250)


if __name__ == "__main__":
    unittest.main()
