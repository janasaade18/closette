"""Fix cutout: strokes on a saved cutout, with the brush finding the edge."""

import io
import json
import sys
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from quality.refine import (
    BadEdits,
    CutoutEditor,
    NothingLeft,
    _Canvas,
    _enlarge,
    _read_source,
    changed_share,
    make_source,
    read_strokes,
)

FLOOR, STRAP = (150, 120, 90), (170, 20, 35)


def stroke(mode, points, size=0.12, smart=True):
    return {"mode": mode, "size": size, "smart": smart, "points": points}


class RefineTest(unittest.TestCase):
    """A red bag with a strap the automatic cutout missed, on a brown floor."""

    def setUp(self) -> None:
        photo = np.full((400, 400, 3), FLOOR, dtype=np.uint8)
        photo[200:350, 100:300] = STRAP  # the bag
        photo[80:200, 190:206] = STRAP  # its strap
        noise = np.random.default_rng(0).integers(-6, 7, photo.shape)
        self.photo = Image.fromarray(np.clip(photo + noise, 0, 255).astype(np.uint8))
        self.bag = np.zeros((400, 400), dtype=np.float32)
        self.bag[200:350, 100:300] = 1.0
        self.whole = self.bag.copy()
        self.whole[80:200, 190:206] = 1.0
        self.editor = CutoutEditor()
        self.source = make_source(self.photo, self.bag)
        # make_source keeps the piece and 35% around it.
        self.left, self.top = 30, 130

    def at(self, x, y):
        width, height = Image.open(io.BytesIO(self.source)).size
        return [(x - self.left) / width, (y - self.top) / height]

    def solid(self, strokes, has_photo=True):
        image = self.editor.preview(self.source, read_strokes(strokes), has_photo=has_photo)
        return np.asarray(image)[..., 3] >= 128

    def test_the_source_keeps_the_photo_under_the_transparent_part(self) -> None:
        source = Image.open(io.BytesIO(self.source))
        self.assertEqual(source.size, (340, 270))
        floor = np.asarray(source)[5, 5]
        self.assertEqual(int(floor[3]), 0)
        self.assertLess(int(np.abs(floor[:3].astype(int) - FLOOR).max()), 14)

    def test_a_rough_stroke_brings_the_strap_back_without_the_floor(self) -> None:
        line = [self.at(194, 135), self.at(203, 160), self.at(195, 195)]
        strap = np.zeros((270, 340), dtype=bool)
        strap[8:62, 160:176] = True  # 138..192 down, 190..206 across
        floor = np.zeros_like(strap)
        floor[8:62, 140:155] = floor[8:62, 181:196] = True
        smart = self.solid([stroke("keep", line)])
        self.assertGreater(smart[strap].mean(), 0.97)
        self.assertLess(smart[floor].mean(), 0.02)
        plain = self.solid([stroke("keep", line, smart=False)])
        self.assertGreater(plain[floor].mean(), 0.3)

    def test_erasing_floor_next_to_the_bag_leaves_the_bag(self) -> None:
        wrong = self.bag.copy()
        wrong[230:300, 300:330] = 1.0  # a piece of floor that was kept
        self.source = make_source(self.photo, wrong)
        self.left, self.top = 19, 119
        solid = self.solid([stroke("erase", [self.at(312, 235), self.at(312, 295)], size=0.14)])
        self.assertLess(solid[230 - 119 : 300 - 119, 306 - 19 : 326 - 19].mean(), 0.05)
        self.assertGreater(solid[230 - 119 : 300 - 119, 280 - 19 : 298 - 19].mean(), 0.95)

    def test_black_bits_next_to_black_trousers_go(self) -> None:
        # The bits have the trousers' color, so the brush used to keep them.
        photo = np.full((400, 400, 3), (190, 180, 170), dtype=np.uint8)
        cut = np.zeros((400, 400), dtype=np.float32)
        for area in ((slice(60, 340), slice(120, 240)), (slice(300, 312), slice(262, 280)), (slice(322, 330), slice(270, 276))):
            photo[area] = (14, 16, 20)
            cut[area] = 1.0
        self.source = make_source(Image.fromarray(photo), cut)
        self.left, self.top = 22, 0  # 35% of 280 px, and no further than the photo
        dab = [self.at(260, 306), self.at(282, 306), self.at(273, 326)]
        solid = self.solid([stroke("erase", dab, size=0.09)])
        self.assertEqual(int(solid[290:, 255 - self.left :].sum()), 0)
        self.assertGreater(solid[60:340, 120 - self.left : 236 - self.left].mean(), 0.98)

    def test_a_far_speck_does_not_shrink_the_piece(self) -> None:
        # 12 px of dust next to a white dress made it half as wide everywhere.
        with_speck = self.bag.copy()
        with_speck[250:256, 330:332] = 1.0
        source = make_source(self.photo, with_speck)
        cutout, _ = self.editor.final(source, [], has_photo=True)
        clean, _ = self.editor.final(self.source, [], has_photo=True)
        self.assertEqual(cutout.size, clean.size)
        self.assertEqual(self.editor.cropped(source, [], has_photo=True).size, clean.size)

    def test_a_small_part_that_was_brought_back_stays(self) -> None:
        dot = [stroke("keep", [self.at(320, 150)], size=0.02, smart=False)]
        cutout, _ = self.editor.final(self.source, read_strokes(dot), has_photo=True)
        clean, _ = self.editor.final(self.source, [], has_photo=True)
        self.assertGreater(cutout.height, clean.height + 30)

    def test_what_is_saved_is_what_was_shown(self) -> None:
        # A phone photo is larger than the preview. The strokes used to be drawn
        # again at full size, which left bits the user had seen disappear.
        rng = np.random.default_rng(5)
        small = np.full((160, 160, 3), (150, 120, 90), dtype=np.int16)
        small[20:140, 30:90] = (30, 32, 40)
        small = np.clip(small + rng.integers(-25, 26, small.shape), 0, 255).astype(np.uint8)
        photo = Image.fromarray(small).resize((1600, 1600), Image.Resampling.BICUBIC)
        cut = np.zeros((1600, 1600), dtype=np.float32)
        cut[200:1400, 300:900] = 1.0
        cut[900:1300, 900:1100] = 1.0  # floor that was kept
        source = make_source(photo, cut)
        points = [[0.62, 0.55], [0.66, 0.66], [0.6, 0.72], [0.67, 0.8]]
        strokes = read_strokes([stroke("erase", points, size=0.07)])
        shown = np.asarray(self.editor.preview(source, strokes, has_photo=True))[..., 3]
        full = _Canvas(_read_source(source, 1600), True)
        small_canvas = self.editor._canvas(source, True, 1024)
        saved = _enlarge(small_canvas.automatic, small_canvas.draw(strokes), full.automatic)
        self.assertGreater(full.automatic.shape[0], shown.shape[0])
        again = np.asarray(Image.fromarray(saved).resize(shown.shape[::-1], Image.Resampling.BOX))
        self.assertEqual(int(((again > 0.4) & (shown < 20)).sum()), 0)
        self.assertEqual(int(((again < 0.6) & (shown > 235)).sum()), 0)

    def test_undo_gives_back_the_same_picture(self) -> None:
        first = stroke("erase", [self.at(150, 250)])
        second = stroke("erase", [self.at(250, 300)])
        before = self.solid([first])
        self.assertFalse(np.array_equal(before, self.solid([first, second])))
        np.testing.assert_array_equal(before, self.solid([first]))
        np.testing.assert_array_equal(self.solid([]), CutoutEditorOnce(self.source))

    def test_an_old_piece_only_gets_back_what_was_erased(self) -> None:
        erase = stroke("erase", [self.at(200, 270)], smart=False)
        keep = stroke("keep", [self.at(200, 270), self.at(200, 160)], size=0.3)
        self.assertLess(self.solid([erase], has_photo=False).sum(), self.solid([], has_photo=False).sum())
        np.testing.assert_array_equal(self.solid([erase, keep], has_photo=False), self.solid([], has_photo=False))
        self.assertIsNone(self.editor.photo(self.source, has_photo=False))

    def test_the_finished_cutout_is_cropped_and_measured(self) -> None:
        line = [self.at(198, 135), self.at(198, 195)]
        cutout, changed = self.editor.final(self.source, read_strokes([stroke("keep", line)]), has_photo=True)
        self.assertEqual(cutout.mode, "RGBA")
        self.assertGreater(cutout.height, 200)  # the strap made it taller than the bag
        self.assertGreater(changed, 0.01)
        self.assertLess(changed, 0.2)
        self.assertEqual(self.editor.final(self.source, [], has_photo=True)[1], 0.0)

    def test_an_empty_cutout_is_never_saved(self) -> None:
        everything = [stroke("erase", [[x / 4, y / 4] for y in range(5) for x in range(5)], size=0.5, smart=False)]
        with self.assertRaises(NothingLeft):
            self.editor.final(self.source, read_strokes(everything), has_photo=True)

    def test_bad_strokes_are_refused(self) -> None:
        for bad in ("{", {}, [{}], [stroke("paint", [[0, 0]])], [stroke("keep", [])], [stroke("keep", [[0, 9]])],
                    [stroke("keep", [[0, 0]], size=3)], [stroke("keep", [[0, float("nan")]])]):
            with self.subTest(bad=str(bad)[:40]), self.assertRaises(BadEdits):
                read_strokes(bad)
        self.assertEqual(len(read_strokes(json.dumps([stroke("keep", [[0.5, 0.5]])]))), 1)

    def test_a_file_that_is_not_a_picture(self) -> None:
        with self.assertRaises(BadEdits):
            self.editor.preview(b"nope", [], has_photo=True)

    def test_changed_share(self) -> None:
        self.assertEqual(changed_share(self.bag, self.bag), 0.0)
        self.assertAlmostEqual(changed_share(self.bag, self.whole), 1920 / (30000 + 1920), places=3)


def CutoutEditorOnce(source):
    return np.asarray(CutoutEditor().preview(source, [], has_photo=True))[..., 3] >= 128


if __name__ == "__main__":
    unittest.main()
