"""Tests for the BiRefNet + SegFormer cutout. No model weights needed: the matte is faked."""

from __future__ import annotations

import unittest

import numpy as np
from PIL import Image

from quality import compose
from inference.localize import lone_item_mask
from quality.garment_cutout import CutoutFailed, build_cutout, compose_cutout

RED = np.array([0.85, 0.10, 0.10], dtype=np.float32)
BLUE = np.array([0.10, 0.20, 0.90], dtype=np.float32)


def soft_square(shape, top, left, bottom, right, ramp=4):
    """Alpha of a rectangle whose edge fades over `ramp` pixels, like a real matte."""
    height, width = shape
    ys = np.arange(height)[:, None]
    xs = np.arange(width)[None, :]
    inside_y = np.clip(np.minimum(ys - top, bottom - ys) / ramp + 0.5, 0, 1)
    inside_x = np.clip(np.minimum(xs - left, right - xs) / ramp + 0.5, 0, 1)
    return (inside_y * inside_x).astype(np.float32)


def composite(alpha, fg=RED, bg=BLUE):
    a = alpha[..., None]
    return a * fg + (1 - a) * bg


def to_image(rgb):
    return Image.fromarray((np.clip(rgb, 0, 1) * 255).astype(np.uint8))


class FakeMatter:
    available = True
    model_name = "birefnet-fake"
    folder = "fake"

    def __init__(self, matte):
        self.matte = matte

    def ready(self):
        return True

    def predict(self, image):
        resized = Image.fromarray((self.matte * 255).astype(np.uint8)).resize(image.size, Image.Resampling.BILINEAR)
        return np.asarray(resized, dtype=np.float32) / 255.0


class MissingMatter:
    available = False
    model_name = "birefnet-missing"
    folder = "nowhere"

    def ready(self):
        return False


class FilterTests(unittest.TestCase):
    def test_box_blur_keeps_flat_images_flat_up_to_the_edges(self):
        flat = np.full((20, 30), 0.4, dtype=np.float32)
        np.testing.assert_allclose(compose.box_blur(flat, 5), flat, atol=1e-6)

    def test_box_blur_spreads_a_point(self):
        point = np.zeros((11, 11), dtype=np.float32)
        point[5, 5] = 1
        blurred = compose.box_blur(point, 1)
        self.assertAlmostEqual(float(blurred[5, 5]), 1 / 9, places=5)
        self.assertEqual(float(blurred[0, 0]), 0.0)

    def test_guided_filter_follows_the_guide_edge(self):
        guide = np.zeros((40, 40), dtype=np.float32)
        guide[:, 20:] = 1.0
        coarse = np.zeros((40, 40), dtype=np.float32)
        coarse[:, 16:] = 1.0  # mask edge 4 px off the real edge
        refined = compose.guided_filter(guide, coarse, radius=12, eps=1e-4)
        self.assertLess(float(refined[20, 17]), 0.5)
        self.assertGreater(float(refined[20, 22]), 0.5)

    def test_refine_moves_a_coarse_edge_off_the_skin(self):
        shirt = np.array([0.15, 0.25, 0.55], dtype=np.float32)
        skin = np.array([0.85, 0.65, 0.55], dtype=np.float32)
        rgb = np.empty((480, 480, 3), dtype=np.float32)
        rgb[:, :240] = shirt
        rgb[:, 240:] = skin
        coarse = np.zeros((480, 480), dtype=bool)
        coarse[:, :250] = True  # SegFormer spilled 10 px onto the arm
        refined = compose.refine_to_edges(rgb, coarse)
        self.assertGreater(float(refined[240, 230]), 0.95)
        self.assertLess(float(refined[240, 245]), 0.05)


class ForegroundTests(unittest.TestCase):
    def test_edge_colours_lose_the_background(self):
        alpha = soft_square((96, 96), 24, 24, 72, 72, ramp=8)
        image = composite(alpha)
        foreground = compose.estimate_foreground(image, alpha)

        edge = (alpha > 0.2) & (alpha < 0.8)
        before = np.abs(image[edge] - RED).mean()
        after = np.abs(foreground[edge] - RED).mean()
        self.assertLess(after, before * 0.5)

    def test_opaque_pixels_keep_their_colour(self):
        alpha = soft_square((64, 64), 16, 16, 48, 48)
        image = composite(alpha)
        foreground = compose.estimate_foreground(image, alpha)
        np.testing.assert_allclose(foreground[32, 32], image[32, 32], atol=1e-3)


class ComponentTests(unittest.TestCase):
    def test_keeps_both_shoes_and_drops_specks(self):
        alpha = soft_square((120, 200), 40, 20, 90, 80) + soft_square((120, 200), 40, 110, 90, 170)
        alpha[5:8, 190:193] = 1.0  # a speck of dust
        keep = compose.select_components(np.clip(alpha, 0, 1), None)
        self.assertGreater(keep[65, 50], 0.9)
        self.assertGreater(keep[65, 140], 0.9)
        self.assertLess(keep[6, 191], 0.1)

    def test_garment_mask_picks_the_garment_and_keeps_its_missed_sleeve(self):
        shape = (120, 200)
        body = soft_square(shape, 30, 40, 100, 100)
        sleeve = soft_square(shape, 30, 98, 50, 130)  # attached to the body
        other = soft_square(shape, 30, 150, 100, 190)  # a second object in the frame
        alpha = np.clip(body + sleeve + other, 0, 1)
        segformer = np.zeros(shape, dtype=bool)
        segformer[35:95, 45:95] = True  # SegFormer saw the body, not the sleeve

        keep = compose.select_components(alpha, segformer)
        self.assertGreater(keep[40, 120], 0.9)  # sleeve kept
        self.assertLess(keep[60, 170], 0.1)  # other object dropped


class CheckTests(unittest.TestCase):
    def test_worn_when_a_face_is_visible(self):
        labels = np.zeros((100, 100), dtype=np.uint8)
        self.assertFalse(compose.looks_worn(labels))
        labels[5:15, 45:55] = 11  # Face
        self.assertTrue(compose.looks_worn(labels))

    def test_cut_off_and_busy_background(self):
        centred = soft_square((100, 100), 20, 20, 80, 80)
        self.assertEqual(compose.assess(centred, worn=False), [])

        touching = soft_square((100, 100), -10, 20, 80, 80)
        self.assertIn("cut_off", compose.assess(touching, worn=False))

        hazy = centred.copy()
        hazy[hazy < 0.5] = 0.45  # a cloud of half-transparent pixels
        self.assertIn("busy_background", compose.assess(hazy, worn=False))

        self.assertIn("worn", compose.assess(centred, worn=True))
        self.assertEqual(compose.assess(np.zeros((10, 10)), worn=False), ["no_garment"])


class CutoutTests(unittest.TestCase):
    def test_flat_lay_keeps_the_whole_garment_on_transparent_background(self):
        shape = (160, 240)
        garment = np.clip(soft_square(shape, 30, 40, 130, 120) + soft_square(shape, 30, 118, 60, 160), 0, 1)
        clutter = soft_square(shape, 40, 190, 120, 230)
        matte = np.clip(garment + clutter, 0, 1)
        image = to_image(composite(garment))
        segformer = np.zeros(shape, dtype=bool)
        segformer[40:120, 50:110] = True

        rgba, warnings = compose_cutout(image, matte, segformer, np.zeros(shape, dtype=np.uint8))
        pixels = np.asarray(rgba)
        self.assertEqual(rgba.mode, "RGBA")
        self.assertEqual(int(pixels[5, 5, 3]), 0)  # background gone
        self.assertEqual(int(pixels[80, 210, 3]), 0)  # clutter gone
        self.assertGreater(int(pixels[45, 140, 3]), 240)  # sleeve kept
        self.assertGreater(int(pixels[80, 80, 3]), 250)
        self.assertEqual(warnings, [])

    def test_worn_photo_drops_bare_arms(self):
        shape = (160, 160)
        person = soft_square(shape, 10, 40, 150, 120)
        arms = soft_square(shape, 50, 20, 110, 40)
        matte = np.clip(person + arms, 0, 1)
        image = to_image(composite(matte))
        labels = np.zeros(shape, dtype=np.uint8)
        labels[12:30, 70:90] = 11  # Face
        shirt = np.zeros(shape, dtype=bool)
        shirt[40:100, 45:115] = True  # Upper-clothes only
        wide = shirt.copy()
        wide[50:110, 20:40] = True  # SegFormer's arm labels

        rgba, warnings = compose_cutout(image, matte, wide, labels, garment_core=shirt)
        pixels = np.asarray(rgba)
        self.assertGreater(int(pixels[70, 80, 3]), 200)  # shirt kept
        self.assertLess(int(pixels[80, 28, 3]), 30)  # arm dropped
        self.assertLess(int(pixels[20, 80, 3]), 30)  # face dropped
        self.assertIn("worn", warnings)

    def test_build_cutout_uses_birefnet_when_available(self):
        shape = (120, 120)
        matte = soft_square(shape, 20, 20, 100, 100)
        image = to_image(composite(matte))
        result = build_cutout(image, garment_mask=matte > 0.5, label_map=None, matter=FakeMatter(matte))
        self.assertEqual(result.method, "birefnet-fake")
        self.assertEqual(result.image.mode, "RGBA")
        self.assertLess(result.image.size[0], 120)  # cropped to the garment

    def test_without_birefnet_the_outline_is_clean(self):
        shape = (240, 240)
        matte = soft_square(shape, 60, 60, 180, 180)
        image = to_image(composite(matte))
        mask = matte > 0.5
        result = build_cutout(image, garment_mask=mask, label_map=None, matter=MissingMatter())
        self.assertEqual(result.method, "segformer-outline")
        alpha = np.asarray(result.image)[..., 3]
        # The old backup spread a blurry halo this wide around the garment.
        halo = ((alpha > 12) & (alpha < 243)).sum() / (alpha >= 243).sum()
        self.assertLess(halo, 0.10)
        self.assertGreater(result.image.size[0], 115)
        self.assertLess(result.image.size[0], 145)

    def test_scraps_are_never_saved(self):
        image = Image.new("RGB", (200, 200), (120, 120, 120))
        smear = np.zeros((50, 50), dtype=np.float32)
        smear[10:40, 10:40] = 0.45
        smear[20:24, 20:24] = 0.6
        with self.assertRaises(CutoutFailed):
            build_cutout(image, garment_mask=None, label_map=None, foreground=smear, matter=MissingMatter())

    def test_birefnet_that_lost_the_garment_is_not_trusted(self):
        shape = (200, 200)
        garment = soft_square(shape, 40, 40, 160, 160)
        speck = soft_square(shape, 40, 40, 60, 60)
        result = build_cutout(
            to_image(composite(garment)), garment_mask=garment > 0.5, label_map=None, matter=FakeMatter(speck)
        )
        self.assertEqual(result.method, "segformer-outline")


class DustTests(unittest.TestCase):
    def test_specks_go_and_parts_stay(self):
        alpha = np.zeros((300, 300), dtype=np.float32)
        alpha[50:250, 50:150] = 1.0  # a dress
        alpha[20:30, 80:92] = 1.0  # its loose strap end
        alpha[100:104, 280:283] = 0.6  # a speck
        cleaned = compose.drop_dust(alpha)
        self.assertEqual(float(cleaned[100:104, 280:283].max()), 0.0)
        np.testing.assert_array_equal(cleaned[:, :200], alpha[:, :200])

    def test_two_earrings_both_stay(self):
        alpha = np.zeros((100, 100), dtype=np.float32)
        alpha[10:20, 10:20] = alpha[10:20, 60:69] = 1.0
        np.testing.assert_array_equal(compose.drop_dust(alpha), alpha)


class RedSandalsTests(unittest.TestCase):
    """SegFormer read two red sandals as "top" and "bag" with a speck of "shoe"."""

    SHAPE = (300, 300)

    def setUp(self):
        self.left = soft_square(self.SHAPE, 40, 40, 260, 140)
        self.right = soft_square(self.SHAPE, 40, 160, 260, 260)
        self.both = np.clip(self.left + self.right, 0, 1)
        self.photo = to_image(composite(self.both))
        self.labels = np.zeros(self.SHAPE, dtype=np.uint8)
        self.labels[self.both >= 0.5] = 4  # Upper-clothes: the insoles
        self.labels[180:260][self.both[180:260] >= 0.5] = 16  # Bag: the red straps
        self.labels[230:245, 160:180] = 9  # Left-shoe, a speck

    def share(self, mask, shoe):
        return float(mask[shoe >= 0.5].mean())

    def test_the_speck_is_not_the_pair(self):
        mask = lone_item_mask(self.labels, footwear=True)
        self.assertGreater(self.share(mask, self.left), 0.99)
        self.assertGreater(self.share(mask, self.right), 0.99)

    def test_a_labelled_shoe_wins_over_other_clothes(self):
        labels = np.zeros(self.SHAPE, dtype=np.uint8)
        labels[self.left >= 0.5] = 9
        labels[self.right >= 0.5] = 4  # a shirt next to the shoe
        mask = lone_item_mask(labels, footwear=True)
        self.assertGreater(self.share(mask, self.left), 0.99)
        self.assertLess(self.share(mask, self.right), 0.01)

    def test_both_shoes_are_cut_out_with_and_without_birefnet(self):
        for matter in (MissingMatter(), FakeMatter(self.both)):
            result = build_cutout(
                self.photo,
                garment_mask=self.labels == 4,
                label_map=self.labels,
                garment_core=self.labels == 4,
                foreground=self.both,
                matter=matter,
                footwear=True,
            )
            solid = np.asarray(result.image)[..., 3] >= 128
            self.assertAlmostEqual(int(solid.sum()) / float(self.both.sum()), 1.0, delta=0.05)


class PairTests(unittest.TestCase):
    """Two dark slides on a light floor, as people photograph shoes."""

    SHAPE = (400, 480)
    SLIDE = np.array([0.11, 0.11, 0.13], dtype=np.float32)
    FLOOR = np.array([0.80, 0.78, 0.74], dtype=np.float32)

    def setUp(self):
        self.left = soft_square(self.SHAPE, 60, 60, 340, 180)
        self.right = soft_square(self.SHAPE, 60, 280, 340, 400)
        self.both = np.clip(self.left + self.right, 0, 1)
        self.photo = to_image(composite(self.both, fg=self.SLIDE, bg=self.FLOOR))
        self.labels = np.zeros(self.SHAPE, dtype=np.uint8)
        self.labels[self.left >= 0.5] = 9  # only the left shoe was recognised

    def kept(self, image, shoe):
        alpha = np.asarray(image)[..., 3] > 127
        return float(alpha[shoe >= 0.5].mean())

    def cut(self, labels, matte=None):
        shoes = labels == 9
        rgba, warnings = compose_cutout(
            self.photo, self.both if matte is None else matte, shoes, labels, shoes, footwear=True
        )
        return rgba, warnings

    def test_keeps_the_shoe_segformer_did_not_recognise(self):
        rgba, _ = self.cut(self.labels)
        self.assertGreater(self.kept(rgba, self.left), 0.99)
        self.assertGreater(self.kept(rgba, self.right), 0.99)

    def test_a_dark_shoe_read_as_hair_is_not_a_person(self):
        self.labels[150:250, 300:380] = 2  # Hair
        rgba, warnings = self.cut(self.labels)
        self.assertGreater(self.kept(rgba, self.left), 0.99)
        self.assertGreater(self.kept(rgba, self.right), 0.99)
        self.assertNotIn("worn", warnings)

    def test_something_else_next_to_one_shoe_is_dropped(self):
        rgb = composite(self.both, fg=self.SLIDE, bg=self.FLOOR)
        rgb[self.right >= 0.5] = RED  # same size, different colour
        self.photo = to_image(rgb)
        rgba, _ = self.cut(self.labels)
        self.assertGreater(self.kept(rgba, self.left), 0.99)
        self.assertLess(self.kept(rgba, self.right), 0.01)

    def test_other_garments_do_not_pull_in_a_lookalike(self):
        shirt = self.labels == 9
        rgba, _ = compose_cutout(self.photo, self.both, shirt, self.labels * 0, shirt)
        self.assertLess(self.kept(rgba, self.right), 0.01)

    def test_looks_again_for_a_shoe_the_matte_left_out(self):
        left, right = self.left, self.right

        class OneShoeMatter(FakeMatter):
            calls = 0

            def predict(self, image):
                self.calls += 1
                if self.calls == 1:
                    return left.copy()  # the full photo: only one shoe noticed
                rgb = np.asarray(image, dtype=np.float32) / 255.0
                return (rgb.mean(axis=2) < 0.45).astype(np.float32)

        self.labels[right >= 0.5] = 10
        matter = OneShoeMatter(left)
        result = build_cutout(
            self.photo, garment_mask=self.labels > 0, label_map=self.labels, matter=matter, footwear=True
        )
        self.assertEqual(matter.calls, 2)
        self.assertGreater(result.image.size[0], 330)  # wide enough for both shoes

    def test_lookalike_colours_do_not_bite_into_the_garment(self):
        rgb = composite(self.both, fg=self.SLIDE, bg=self.FLOOR)
        rng = np.random.default_rng(0)
        rgb = np.clip(rgb + rng.normal(0, 0.03, rgb.shape), 0, 1).astype(np.float32)
        mask = self.left >= 0.5
        refined = compose.refine_to_edges(rgb, mask, person=self.both >= 0.5)
        inside = compose.erode(mask, 3)  # past the photo's own soft edge
        self.assertGreater(float((refined[inside] > 0.5).mean()), 0.995)


class WornTests(unittest.TestCase):
    def test_hair_counts_only_next_to_arms_or_legs(self):
        labels = np.zeros((100, 100), dtype=np.uint8)
        labels[:20, 40:60] = 2
        self.assertFalse(compose.looks_worn(labels))
        labels[30:60, 20:30] = 14
        self.assertTrue(compose.looks_worn(labels))

    def test_a_printed_shoe_read_as_a_face_is_not_a_person(self):
        labels = np.zeros((100, 100), dtype=np.uint8)
        labels[40:50, 40:50] = 11
        self.assertFalse(compose.looks_worn(labels, footwear=True))
        self.assertTrue(compose.looks_worn(labels))


if __name__ == "__main__":
    unittest.main()
