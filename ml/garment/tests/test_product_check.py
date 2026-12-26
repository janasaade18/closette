"""Product photo rules on drawn label maps (no FastAPI or models needed)."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from inference.localize import localization_from_label_map
from inference.pipeline import GarmentPipeline
from quality.product_check import SegmenterMissing, check_product
from quality.product_photo import check_photo, is_too_dark
from tests.test_pipeline import FakeClassifier, FakeSegmenter

UPPER, PANTS, DRESS, FACE, SHOE, ARM = 4, 6, 7, 11, 9, 14
SIZE = (800, 1000)


def drawn(*boxes) -> np.ndarray:
    """Label map from (label, top, bottom, left, right) in percent."""
    labels = np.zeros((100, 100), dtype=np.uint8)
    for label, top, bottom, left, right in boxes:
        labels[top:bottom, left:right] = label
    return labels


TOP = (UPPER, 20, 50, 30, 70)
TROUSERS = (PANTS, 50, 90, 32, 68)
HEAD = (FACE, 5, 20, 42, 58)
ARMS = (ARM, 22, 50, 22, 30)


def check(labels, category="Tops", **extra):
    return check_photo(labels, size=extra.pop("size", SIZE), category=category, **extra)


class RulesTest(unittest.TestCase):
    def assertAnswer(self, decision, status, *reasons):
        self.assertEqual((decision.status, decision.reasons), (status, list(reasons)))

    def test_one_product_alone_is_approved(self) -> None:
        self.assertAnswer(check(drawn(TOP)), "approved")
        self.assertAnswer(check(drawn(TROUSERS), "Bottoms"), "approved")

    def test_a_full_outfit_on_a_person_is_rejected(self) -> None:
        for category in ("Tops", "Bottoms", "Outerwear", "Shoes", "Accessories", None):
            self.assertAnswer(check(drawn(HEAD, ARMS, TOP, TROUSERS), category), "rejected", "full_outfit")

    def test_an_outfit_without_a_head_is_rejected(self) -> None:
        shoes = (SHOE, 90, 96, 35, 65)
        self.assertAnswer(check(drawn(TOP, TROUSERS, shoes)), "rejected", "full_outfit")

    def test_an_outfit_laid_flat_is_rejected(self) -> None:
        apart = drawn((UPPER, 5, 45, 5, 45), (PANTS, 30, 90, 60, 90))
        self.assertAnswer(check(apart), "rejected", "full_outfit")
        self.assertAnswer(check(drawn(TOP, TROUSERS)), "rejected", "full_outfit")

    def test_one_garment_worn_is_approved_with_a_tip(self) -> None:
        decision = check(drawn(HEAD, ARMS, (DRESS, 20, 80, 30, 70)), "Dresses")
        self.assertAnswer(decision, "approved")
        self.assertEqual(decision.tips, ["worn"])
        # A sliver of trousers under a top is not an outfit.
        self.assertAnswer(check(drawn(HEAD, ARMS, TOP, (PANTS, 50, 53, 32, 68))), "approved")

    def test_a_face_printed_on_a_shirt_is_not_a_person(self) -> None:
        decision = check(drawn(TOP, (FACE, 28, 42, 42, 58), (PANTS, 50, 58, 30, 70)))
        self.assertEqual(decision.measures["person"], 0)
        self.assertAnswer(decision, "review", "maybe_outfit")

    def test_a_possible_jumpsuit_goes_to_an_admin(self) -> None:
        self.assertAnswer(check(drawn(HEAD, ARMS, TOP, TROUSERS), "Dresses"), "review", "maybe_outfit")

    def test_two_of_the_same_item_go_to_an_admin(self) -> None:
        two = drawn((UPPER, 20, 60, 5, 40), (UPPER, 20, 60, 60, 95))
        self.assertAnswer(check(two), "review", "several_items")

    def test_photos_that_show_too_little(self) -> None:
        self.assertAnswer(check(None), "rejected", "no_garment")
        self.assertAnswer(check(drawn((UPPER, 40, 55, 40, 55))), "rejected", "too_far")
        self.assertAnswer(check(drawn(TOP), size=(480, 900)), "rejected", "too_small")
        self.assertAnswer(check(drawn(TOP), too_dark=True), "rejected", "too_dark")

    def test_shoes_and_bags_are_not_judged_by_clothing_labels(self) -> None:
        boot = drawn((DRESS, 20, 60, 30, 70), (PANTS, 60, 80, 30, 70))
        self.assertAnswer(check(boot, "Shoes"), "approved")
        self.assertAnswer(check(None, "Jewelry"), "approved")

    def test_a_confident_other_type_goes_to_an_admin(self) -> None:
        labels = drawn(TOP)
        self.assertAnswer(
            check(labels, "Bottoms", garment_group="tops", garment_confidence=0.9), "review", "category_mismatch"
        )
        self.assertAnswer(check(labels, "Bottoms", garment_group="tops", garment_confidence=0.4), "approved")

    def test_white_backgrounds_are_fine_and_black_photos_are_not(self) -> None:
        studio = Image.new("RGB", (100, 100), (250, 250, 250))
        self.assertFalse(is_too_dark(studio))
        self.assertTrue(is_too_dark(Image.new("RGB", (100, 100), (20, 20, 20))))


class CheckProductTest(unittest.TestCase):
    def ask(self, labels, category="Tops", segmenter=True):
        localization = localization_from_label_map(labels, min_area_ratio=0.01)
        self.classifier = FakeClassifier({"t-shirt": 0.92, "polo": 0.04})
        pipeline = GarmentPipeline(self.classifier, FakeSegmenter(localization) if segmenter else None)
        photo = Image.new("RGB", (600, 600), (150, 140, 130))
        return check_product(pipeline, photo, category=category)

    def full(self, *boxes) -> np.ndarray:
        return np.kron(drawn(*boxes), np.ones((6, 6), dtype=np.uint8))

    def test_an_approved_photo_comes_back_described(self) -> None:
        described = {"color": {"primary": {"name": "lime"}}, "pattern": {"primary": "solid"}}
        with patch("quality.product_check._color_pattern") as cp:
            cp.return_value._describe.return_value = described
            body = self.ask(self.full(TOP))
        self.assertEqual(body["status"], "approved")
        self.assertEqual(body["details"]["subcategory"], "t-shirt")
        self.assertEqual(body["details"]["color"]["primary"]["name"], "lime")

    def test_a_type_from_another_category_is_not_trusted(self) -> None:
        with patch("quality.product_check._color_pattern") as cp:
            cp.return_value._describe.return_value = {}
            self.assertTrue(self.ask(self.full(TOP), "Tops")["details"]["sure"])
            self.assertFalse(self.ask(self.full(TOP), "Shoes")["details"]["sure"])

    def test_a_rejected_photo_explains_itself_and_skips_the_type_model(self) -> None:
        body = self.ask(self.full(HEAD, ARMS, TOP, TROUSERS))
        self.assertEqual(body["status"], "rejected")
        self.assertIn("full outfit", body["reasons"][0]["message"])
        self.assertIsNone(body["details"])
        self.assertEqual(self.classifier.calls, 0)

    def test_missing_details_do_not_block_a_photo(self) -> None:
        with patch("quality.product_check._color_pattern") as cp:
            cp.return_value._describe.side_effect = RuntimeError("no model")
            body = self.ask(self.full(TOP))
        self.assertEqual(body["status"], "approved")
        self.assertIsNone(body["details"]["color"])

    def test_a_necklace_segformer_cannot_see_is_still_named(self) -> None:
        photo = Image.new("RGB", (600, 600), (240, 238, 235))
        photo.paste((190, 150, 60), (250, 150, 350, 420))
        with patch("quality.product_check._color_pattern") as cp:
            cp.return_value._describe.return_value = {}
            for category in ("Accessories", "Jewelry"):
                pipeline = GarmentPipeline(FakeClassifier({"necklace": 0.9}), FakeSegmenter(None))
                body = check_product(pipeline, photo, category=category)
                self.assertEqual(body["status"], "approved")
                self.assertEqual((body["details"]["subcategory"], body["details"]["sure"]), ("necklace", True))

    def test_nothing_is_approved_without_the_segmentation_model(self) -> None:
        with self.assertRaises(SegmenterMissing):
            self.ask(self.full(TOP), segmenter=False)


if __name__ == "__main__":
    unittest.main()
