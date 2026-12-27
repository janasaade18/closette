"""Cutout outline without BiRefNet: SegFormer's "this is not background" map.

SegFormer often names a lone item wrongly. Two red sandals come back as part
"top", part "bag" and a speck of "shoe". But all its labels together follow the
item closely, because it does know what the background is. So the backup cutout
uses that map and ignores the names.

It is used while BiRefNet is downloading or can't run. BiRefNet is still better
at straps, laces and fur.
"""

from __future__ import annotations

import numpy as np
from PIL import Image

from quality import compose

# Below LOW is background, above HIGH is the item, in between is the soft edge.
LOW, HIGH = 0.40, 0.75


def outline_matte(image: Image.Image, foreground: np.ndarray) -> np.ndarray:
    """Alpha in 0..1 at the image's size from SegFormer's coarse foreground map (0..1)."""
    width, height = image.size
    if foreground.shape != (height, width):
        resized = Image.fromarray(np.asarray(foreground, dtype=np.float32), mode="F")
        foreground = np.asarray(resized.resize((width, height), Image.Resampling.BICUBIC))
    foreground = np.clip(foreground, 0.0, 1.0).astype(np.float32)
    foreground = _fill_on_plain_background(image, foreground)
    # Move the coarse edge onto the edge in the photo. Each color channel is
    # followed on its own: red leather on brown wood hardly differs in gray.
    rgb = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
    radius = max(2, min(width, height) // 160)
    followed = np.mean(
        [compose.guided_filter(rgb[..., channel], foreground, radius, 1e-3) for channel in range(3)], axis=0
    )
    alpha = np.clip((followed - LOW) / (HIGH - LOW), 0.0, 1.0)
    return alpha * alpha * (3.0 - 2.0 * alpha)  # smoothstep: a short, clean edge


def _fill_on_plain_background(image: Image.Image, foreground: np.ndarray) -> np.ndarray:
    """Close the holes SegFormer leaves in a belt or a woven sandal.

    On a plain background the item is also simply what has another color. A
    pixel is added when its color is closer to the item than to the background,
    which keeps most of the shadow out.
    """
    from inference.plain_item import find_plain_item

    plain = find_plain_item(image)
    if plain is None:
        return foreground
    rgb = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
    item, background = foreground >= 0.9, (foreground <= 0.05) & ~plain.mask
    if item.sum() < 50 or background.sum() < 50:
        return foreground
    missing = plain.mask & (foreground < 0.9)
    pixels = rgb[missing]
    if not len(pixels):
        return foreground
    to_item = compose._nearest_distance(pixels, compose.palette(rgb[item], k=6))
    to_background = compose._nearest_distance(pixels, compose.palette(rgb[background], k=6))
    added = np.zeros(foreground.shape, dtype=np.float32)
    added[missing] = to_item < 0.5 * to_background
    return np.maximum(foreground, compose.box_blur(added, 1))


def foreground_from_mask(mask: np.ndarray) -> np.ndarray:
    """A hard mask with a softened edge, for when only a mask is known."""
    radius = max(1, min(mask.shape) // 200)
    return compose.box_blur(mask.astype(np.float32), radius)
