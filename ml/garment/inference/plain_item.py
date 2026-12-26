"""Find one item lying on a plain background.

SegFormer has no label for jewelry, and it often misses a bag, belt or hat that
nobody is wearing. On a plain surface the item is simply what differs from the
background, so no model is needed. A busy background gives no answer.
"""

from __future__ import annotations

import numpy as np
from PIL import Image

from inference.localize import Localization

GRID = 320  # px, longest side: plenty for a box, and quick
BORDER = 0.04  # of the shorter side, all the way round
PLAIN = 0.09  # 90% of the border stays this close to its middle color (0..1)
MIN_CONTRAST = 0.10
MIN_SHARE = 0.002  # an earring in a wide photo
MAX_SHARE = 0.70
SPECK = 0.06  # of the largest piece
MAX_TOUCH = 0.25  # of the border: the item must not run out of the photo


def find_plain_item(image: Image.Image) -> Localization | None:
    from quality.compose import dilate, label_components, resize_mask

    rgb_image = image.convert("RGB")
    width, height = rgb_image.size
    scale = min(1.0, GRID / max(width, height))
    grid = (max(1, round(width * scale)), max(1, round(height * scale)))
    rgb = np.asarray(rgb_image.resize(grid, Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
    edge = max(2, round(BORDER * min(grid)))
    if min(grid) <= 4 * edge:
        return None

    border = np.ones(rgb.shape[:2], dtype=bool)
    border[edge:-edge, edge:-edge] = False
    backdrop = np.median(rgb[border], axis=0)
    distance = np.sqrt(((rgb - backdrop) ** 2).sum(axis=2))
    spread = float(np.percentile(distance[border], 90))
    if spread > PLAIN:
        return None

    item = distance > max(MIN_CONTRAST, 2.0 * spread)
    # A thin chain breaks into beads at this size; join them before counting.
    labels, count = label_components(dilate(item, 2))
    if count == 0:
        return None
    areas = np.bincount(labels[item], minlength=count + 1)
    areas[0] = 0
    keep = areas >= SPECK * areas.max()
    keep[0] = False
    item &= keep[labels]
    if not MIN_SHARE <= item.mean() <= MAX_SHARE or item[border].mean() > MAX_TOUCH:
        return None

    ys, xs = np.nonzero(item)
    bbox = (
        int(xs.min() * width / grid[0]),
        int(ys.min() * height / grid[1]),
        int(np.ceil((xs.max() + 1) * width / grid[0])),
        int(np.ceil((ys.max() + 1) * height / grid[1])),
    )
    return Localization(bbox=bbox, mask=resize_mask(item, (width, height)), coarse_label=None, groups=None)
