"""Fix cutout: the user paints on a cutout, and the brush finds the real edge.

The closet keeps, for each piece, its photo with the automatic cutout as the
transparency (the "source"). The user's strokes are stored as lines, not as
pixels, so they are small to send, can be undone one by one, and are always
drawn on the source at full quality.

A finger is much wider than a strap. With `smart` on, the stroke only says
WHAT to bring back or erase: the colors under the middle of the stroke. Within
the painted area, each spot goes to those colors or to the other side,
whichever it looks more like, and the new edge then follows the photo.
"""

from __future__ import annotations

import hashlib
import io
import json
import threading
from collections import OrderedDict
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageDraw

from quality import compose
from quality.cutout import crop_to_alpha

SOURCE_MAX_SIDE = 1600
CROP_PADDING = 0.06
SOURCE_MARGIN = 0.35  # of the piece, kept around it so cut-off parts can come back
PREVIEW_MAX_SIDE = 1024
MAX_STROKES = 300
MAX_POINTS = 12_000
MIDDLE = 0.35  # of the brush: what the user surely means
# Closer than this, the two sides look the same (a black shoe on a black floor)
# and the brush does exactly what was painted.
SAME_LOOK = 0.09
KEEP_SOURCES = 4


class BadEdits(ValueError):
    """The strokes or the source can't be read."""


class NothingLeft(Exception):
    """Everything was erased."""


@dataclass(frozen=True)
class Stroke:
    erase: bool
    size: float  # brush width, as a share of the longer side
    smart: bool
    points: tuple[tuple[float, float], ...]  # 0..1 across and down


def read_strokes(value) -> list[Stroke]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError as error:
            raise BadEdits("strokes must be JSON") from error
    if not isinstance(value, list) or len(value) > MAX_STROKES:
        raise BadEdits(f"strokes must be a list of at most {MAX_STROKES}")
    strokes, total = [], 0
    for item in value:
        try:
            mode, size = item["mode"], float(item["size"])
            points = tuple((float(x), float(y)) for x, y in item["points"])
        except (KeyError, TypeError, ValueError) as error:
            raise BadEdits("a stroke needs mode, size and points") from error
        total += len(points)
        good = mode in ("erase", "keep") and 0.002 <= size <= 0.5 and points and total <= MAX_POINTS
        if not good or not all(-1.0 <= value <= 2.0 for point in points for value in point):
            raise BadEdits("a stroke is out of range")
        strokes.append(Stroke(mode == "erase", size, bool(item.get("smart", True)), points))
    return strokes


# ---------------------------------------------------------------- the source


def make_source(photo: Image.Image, alpha: np.ndarray) -> bytes:
    """The photo around the piece, with the automatic cutout as its transparency."""
    height, width = alpha.shape
    ys, xs = np.nonzero(alpha >= 0.04)
    if ys.size:
        pad = SOURCE_MARGIN * max(xs.max() - xs.min() + 1, ys.max() - ys.min() + 1)
        box = (
            int(max(0, xs.min() - pad)),
            int(max(0, ys.min() - pad)),
            int(min(width, xs.max() + 1 + pad)),
            int(min(height, ys.max() + 1 + pad)),
        )
    else:
        box = (0, 0, width, height)
    image = photo.convert("RGB")
    image.putalpha(Image.fromarray((np.clip(alpha, 0, 1) * 255 + 0.5).astype(np.uint8)))
    image = image.crop(box)
    if max(image.size) > SOURCE_MAX_SIDE:
        size = _fit(image.size, SOURCE_MAX_SIDE)
        # Apart, because resizing RGBA darkens the photo where it is transparent.
        rgb = image.convert("RGB").resize(size, Image.Resampling.LANCZOS)
        rgb.putalpha(image.getchannel("A").resize(size, Image.Resampling.LANCZOS))
        image = rgb
    buffer = io.BytesIO()
    # exact keeps the photo's colors under the transparent part.
    image.save(buffer, "WEBP", quality=82, alpha_quality=95, method=4, exact=True)
    return buffer.getvalue()


def _fit(size: tuple[int, int], max_side: int) -> tuple[int, int]:
    scale = min(1.0, max_side / max(size))
    return max(1, round(size[0] * scale)), max(1, round(size[1] * scale))


class _Canvas:
    """One source at one size, with the cutout after each stroke so far."""

    def __init__(self, image: Image.Image, has_photo: bool) -> None:
        self.has_photo = has_photo
        self.rgb = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        self.automatic = np.asarray(image.getchannel("A"), dtype=np.float32) / 255.0
        self.steps: list[tuple[Stroke, np.ndarray]] = []
        self.lock = threading.Lock()

    def draw(self, strokes: list[Stroke]) -> np.ndarray:
        with self.lock:
            same = 0
            for (done, _), wanted in zip(self.steps, strokes):
                if done != wanted:
                    break
                same += 1
            del self.steps[same:]
            alpha = self.steps[-1][1] if self.steps else self.automatic
            for stroke in strokes[same:]:
                alpha = apply_stroke(self.rgb, alpha, self.automatic, stroke, has_photo=self.has_photo)
                self.steps.append((stroke, alpha))
            return alpha


class CutoutEditor:
    """Keeps the last few sources open, so each new stroke only draws itself."""

    def __init__(self) -> None:
        self._open: OrderedDict[tuple, _Canvas] = OrderedDict()
        self._lock = threading.Lock()

    def _canvas(self, source: bytes, has_photo: bool, max_side: int) -> _Canvas:
        key = (hashlib.sha256(source).hexdigest(), has_photo, max_side)
        with self._lock:
            canvas = self._open.get(key)
            if canvas is None:
                canvas = self._open[key] = _Canvas(_read_source(source, max_side), has_photo)
            self._open.move_to_end(key)
            while len(self._open) > KEEP_SOURCES:
                self._open.popitem(last=False)
            return canvas

    def preview(self, source: bytes, strokes: list[Stroke], *, has_photo: bool) -> Image.Image:
        """The whole frame, not cropped, so it lies exactly on the photo."""
        canvas = self._canvas(source, has_photo, PREVIEW_MAX_SIDE)
        alpha = _without_dust(canvas.automatic, canvas.draw(strokes))
        return compose.to_rgba(_clean(canvas, alpha), alpha)

    def cropped(self, source: bytes, strokes: list[Stroke], *, has_photo: bool) -> Image.Image:
        """The preview the way the closet will show it, to choose its size."""
        return crop_to_alpha(self.preview(source, strokes, has_photo=has_photo), pad_ratio=CROP_PADDING)

    def photo(self, source: bytes, *, has_photo: bool) -> Image.Image | None:
        if not has_photo:
            return None
        canvas = self._canvas(source, has_photo, PREVIEW_MAX_SIDE)
        return Image.fromarray((canvas.rgb * 255 + 0.5).astype(np.uint8))

    def final(self, source: bytes, strokes: list[Stroke], *, has_photo: bool) -> tuple[Image.Image, float]:
        """(the cutout for the closet, how much of it the user changed 0..1)."""
        canvas = _Canvas(_read_source(source, SOURCE_MAX_SIDE), has_photo)
        # Taken from the preview, not drawn again: at another size the brush can
        # decide differently, and what is saved must be what the user saw.
        small = self._canvas(source, has_photo, PREVIEW_MAX_SIDE)
        alpha = _enlarge(small.automatic, small.draw(strokes), canvas.automatic)
        alpha = _without_dust(canvas.automatic, alpha)
        alpha[alpha < 0.04] = 0.0
        if int((alpha >= 0.5).sum()) < 0.0005 * alpha.size:
            raise NothingLeft
        cutout = compose.to_rgba(_clean(canvas, alpha), alpha)
        return crop_to_alpha(cutout, pad_ratio=CROP_PADDING), changed_share(canvas.automatic, alpha)


def _read_source(source: bytes, max_side: int) -> Image.Image:
    try:
        image = Image.open(io.BytesIO(source))
        image.load()
    except Exception as error:  # noqa: BLE001 - Pillow raises many kinds
        raise BadEdits("the saved photo can't be opened") from error
    image = image.convert("RGBA")
    if max(image.size) <= max_side:
        return image
    size = _fit(image.size, max_side)
    rgb = image.convert("RGB").resize(size, Image.Resampling.LANCZOS)
    rgb.putalpha(image.getchannel("A").resize(size, Image.Resampling.BILINEAR))
    return rgb


def _without_dust(automatic: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    """Without specks, but a small part the user brought back stays."""
    return compose.drop_dust(alpha, spare=alpha > automatic + 0.1)


def _enlarge(automatic: np.ndarray, drawn: np.ndarray, full: np.ndarray) -> np.ndarray:
    """The preview's result at full size. Untouched parts keep their full-size edge."""
    if drawn.shape == full.shape:
        return drawn.copy()
    size = full.shape[::-1]
    touched = compose.dilate(np.abs(drawn - automatic) > 0.02, 2).astype(np.float32)

    def grow(values: np.ndarray) -> np.ndarray:
        return np.asarray(Image.fromarray(values, mode="F").resize(size, Image.Resampling.BILINEAR))

    weight = np.clip(grow(touched), 0.0, 1.0)
    return np.clip(full * (1.0 - weight) + grow(drawn.astype(np.float32)) * weight, 0.0, 1.0)


def changed_share(before: np.ndarray, after: np.ndarray) -> float:
    """0 when nothing changed, 1 when nothing of the automatic cutout is left."""
    a, b = before >= 0.5, after >= 0.5
    either = int((a | b).sum())
    return 0.0 if either == 0 else round(1.0 - int((a & b).sum()) / either, 4)


def _clean(canvas: _Canvas, alpha: np.ndarray) -> np.ndarray:
    """Edge colors without the floor. An old piece has no floor in its colors."""
    if not canvas.has_photo:
        return canvas.rgb
    # Only the soft edge needs it, so only the box around the piece is worked on.
    ys, xs = np.nonzero(alpha > 0)
    if ys.size == 0:
        return canvas.rgb
    top, bottom, left, right = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    area = (slice(max(0, top - 24), bottom + 24), slice(max(0, left - 24), right + 24))
    result = canvas.rgb.copy()
    result[area] = compose.estimate_foreground(canvas.rgb[area], alpha[area])
    return result


# ---------------------------------------------------------------- the brush


def _painted(shape: tuple[int, int], offset: tuple[int, int], points: np.ndarray, width: float) -> np.ndarray:
    """The area a round brush covers, inside a window of the picture."""
    height, wide = shape
    canvas = Image.new("L", (wide, height), 0)
    pen = ImageDraw.Draw(canvas)
    line = [(float(x) - offset[1], float(y) - offset[0]) for x, y in points]
    radius = max(0.5, width / 2)
    if len(line) > 1:
        pen.line(line, fill=255, width=max(1, round(width)))
    for x, y in line:
        pen.ellipse((x - radius, y - radius, x + radius, y + radius), fill=255)
    return np.asarray(canvas) > 0


def apply_stroke(
    rgb: np.ndarray, alpha: np.ndarray, automatic: np.ndarray, stroke: Stroke, *, has_photo: bool = True
) -> np.ndarray:
    """The cutout after one stroke. The arrays passed in are not changed."""
    height, width = alpha.shape
    brush = max(2.0, stroke.size * max(height, width))
    points = np.asarray(stroke.points, dtype=np.float64) * (width, height)
    reach = int(np.ceil(brush * 1.6)) + 4
    top, left = np.floor(points.min(axis=0)[::-1]).astype(int) - reach
    bottom, right = np.ceil(points.max(axis=0)[::-1]).astype(int) + reach
    top, left, bottom, right = max(0, top), max(0, left), min(height, bottom), min(width, right)
    if top >= bottom or left >= right:
        return alpha
    area = (slice(top, bottom), slice(left, right))
    shape = (bottom - top, right - left)
    painted = _painted(shape, (top, left), points, brush)
    if not painted.any():
        return alpha
    photo, now = rgb[area], alpha[area]
    rim = max(1, round(brush * 0.04))
    # Fully painted up to the brush's edge, soft just outside it, so painting
    # the same place twice leaves no seam.
    painted = compose.dilate(painted, rim)
    soft = compose.box_blur(painted.astype(np.float32), rim)

    if not has_photo and not stroke.erase:
        # An old piece: the rest of the photo is gone, only erased parts return.
        change = np.maximum(now, automatic[area] * soft)
    else:
        weight = soft
        if stroke.smart:
            middle = _painted(shape, (top, left), points, max(1.0, brush * MIDDLE))
            weight = _snap(photo, now, painted, middle, brush, erase=stroke.erase) * soft
            if stroke.erase:
                weight = np.maximum(weight, _covered_bits(now, painted))
        change = now * (1.0 - weight) if stroke.erase else 1.0 - (1.0 - now) * (1.0 - weight)
    result = alpha.copy()
    result[area] = change
    return result


def _covered_bits(now: np.ndarray, painted: np.ndarray) -> np.ndarray:
    """Loose bits that were painted over completely.

    They go whatever their color. A black bit next to black trousers looks like
    the trousers, but nobody paints over all of it to keep it.
    """
    labels, count = compose.label_components(now > 0.04)
    outside = np.bincount(labels[~painted], minlength=count + 1)
    covered = outside == 0
    covered[0] = False
    return compose.dilate(covered[labels], 1).astype(np.float32) if covered.any() else np.zeros_like(now)


def _snap(
    photo: np.ndarray, now: np.ndarray, painted: np.ndarray, middle: np.ndarray, brush: float, *, erase: bool
) -> np.ndarray:
    """0..1: the part of the painted area that looks like what is under its middle."""
    around = compose.dilate(painted, max(2, int(brush * 0.6))) & ~painted
    # The other side: the piece when erasing, the floor when bringing back.
    other = (now > 0.9 if erase else now < 0.1) & around
    plain = painted.astype(np.float32)
    if middle.sum() < 8 or other.sum() < 40:
        return plain
    wanted = compose.palette(photo[middle], k=5)
    others = compose.palette(photo[other], k=6)
    # A shaky line also runs over the other side; those colors don't count.
    gaps = np.sqrt(compose._nearest_distance(wanted, others))
    if gaps.max() < SAME_LOOK:
        return plain
    wanted = wanted[gaps >= min(SAME_LOOK, gaps.max())]

    pixels = photo[painted]
    to_wanted = compose._nearest_distance(pixels, wanted)
    to_other = compose._nearest_distance(pixels, others)
    # In doubt, what is under the middle of the brush is what the user means.
    to_wanted = np.where(middle[painted], to_wanted * 0.4, to_wanted)
    chosen = np.zeros(painted.shape, dtype=np.float32)
    chosen[painted] = to_wanted < to_other
    radius = max(1, int(round(brush * 0.03)))
    chosen = compose.box_blur(chosen, radius)
    followed = np.mean(
        [compose.guided_filter(photo[..., channel], chosen, radius + 1, 1e-3) for channel in range(3)], axis=0
    )
    return np.clip((followed - 0.3) / 0.4, 0.0, 1.0).astype(np.float32)
