"""Closet cutout: BiRefNet draws the edge, SegFormer says which object is the garment.

Flat-lay, hanger and mannequin photos (no person):
    keep the matte's connected pieces that overlap SegFormer's garment area.
    Whole pieces are kept, so a sleeve SegFormer mislabelled is not chopped off,
    while other objects in the frame are dropped.

Footwear: both shoes of a pair are kept, even when SegFormer or BiRefNet only
    noticed one of them.

Worn garments (a face, or hair with arms or legs, in the photo):
    the matte cuts the person from the room; SegFormer's garment mask, snapped to
    the photo's edges, cuts the garment from the person.

Edge colours are decontaminated instead of blurred, so there is no halo of the
old background.

While BiRefNet is downloading or can't run, SegFormer's own outline of the item
is used instead (quality.outline). A cutout that is only scraps is never saved:
CutoutFailed asks for another photo.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from PIL import Image

from inference.localize import is_faint, lone_item_mask
from quality import compose
from quality.cutout import crop_to_alpha
from quality.matting import BiRefNetMatter, log, shared_matter
from quality.outline import foreground_from_mask, outline_matte
from quality.refine import make_source

MAX_SIDE = 2048
CROP_PADDING = 0.06
SHOE_IDS = (9, 10)  # SegFormer's Left-shoe and Right-shoe
OUTLINE = "segformer-outline"
# A matte much smaller than what SegFormer sees has lost most of the item.
MIN_SHARE_OF_ITEM = 0.25
MIN_SHARE_OF_PHOTO = 0.002


class CutoutFailed(Exception):
    """The item couldn't be separated from the photo."""


@dataclass
class CutoutResult:
    image: Image.Image
    method: str
    warnings: list[str] = field(default_factory=list)
    # The photo with the cutout as its transparency (WebP), for "Fix cutout".
    source: bytes | None = None


def limit_side(image: Image.Image, max_side: int = MAX_SIDE) -> Image.Image:
    width, height = image.size
    scale = min(1.0, max_side / max(width, height))
    if scale >= 1:
        return image
    return image.resize((int(round(width * scale)), int(round(height * scale))), Image.Resampling.LANCZOS)


def compose_cutout(
    image: Image.Image,
    matte: np.ndarray,
    garment_mask: np.ndarray | None,
    label_map: np.ndarray | None,
    garment_core: np.ndarray | None = None,
    *,
    footwear: bool = False,
    dust: bool = True,
) -> tuple[Image.Image, list[str]]:
    """Combine a BiRefNet matte with SegFormer's view of the garment. Pure numpy.

    `garment_mask` is SegFormer's garment area including sleeves it labelled as
    arms; `garment_core` is the garment class alone, used for worn photos so
    bare arms and legs are not kept. `dust` removes tiny loose specks; off for
    jewelry, where a thin chain can be made of them.
    """
    rgb = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
    size = image.size
    garment = compose.resize_mask(garment_mask.astype(bool), size) if garment_mask is not None else None
    core = compose.resize_mask(garment_core.astype(bool), size) if garment_core is not None else garment
    labels = compose.resize_mask(label_map.astype(np.uint8), size) if label_map is not None else None
    worn = compose.looks_worn(labels, footwear=footwear)

    alpha = np.clip(matte.astype(np.float32), 0.0, 1.0)
    if worn and core is not None and core.any():
        alpha = alpha * compose.refine_to_edges(rgb, core, person=alpha >= 0.5)
        alpha = alpha * compose.select_components(alpha, None)
    else:
        alpha = alpha * compose.select_components(alpha, garment, pair_rgb=rgb if footwear else None)

    # Faint noise far from the garment should be fully transparent.
    alpha[alpha < 0.04] = 0.0
    if dust:
        alpha = compose.drop_dust(alpha)

    foreground = compose.estimate_foreground(rgb, alpha)
    warnings = compose.assess(alpha, worn=worn)
    return compose.to_rgba(foreground, alpha), warnings


def add_missed_shoe(matter, image: Image.Image, matte: np.ndarray, shoes: np.ndarray | None) -> np.ndarray:
    """Look again, up close, at a shoe SegFormer found but the matte left out.

    BiRefNet looks for the main object, so it can return one shoe of a pair.
    """
    if shoes is None or not shoes.any():
        return matte
    width, height = image.size
    grid = compose._small_grid((height, width))
    small = compose.resize_mask(shoes.astype(bool), grid)
    solid = compose.resize_mask(matte >= 0.5, grid)
    labels, count = compose.label_components(small)
    areas = np.bincount(labels.ravel(), minlength=count + 1)
    areas[0] = 0
    result = matte
    for index in np.flatnonzero(areas >= compose.PAIR_SIZE_RATIO * areas.max()):
        shoe = labels == index
        if index == 0 or solid[shoe].mean() >= 0.3:
            continue
        ys, xs = np.nonzero(shoe)
        scale_x, scale_y = width / grid[0], height / grid[1]
        pad = 0.25 * max((xs.max() - xs.min() + 1) * scale_x, (ys.max() - ys.min() + 1) * scale_y)
        left, top = int(max(0, xs.min() * scale_x - pad)), int(max(0, ys.min() * scale_y - pad))
        right = int(min(width, (xs.max() + 1) * scale_x + pad))
        bottom = int(min(height, (ys.max() + 1) * scale_y + pad))
        close_up = matter.predict(image.crop((left, top, right, bottom)))
        result = result.copy()
        region = result[top:bottom, left:right]
        result[top:bottom, left:right] = np.maximum(region, close_up)
    return result


def shoe_mask(label_map: np.ndarray | None, fallback: np.ndarray | None) -> np.ndarray | None:
    """Where the shoes are: SegFormer's shoe labels on a person, else the whole lone item."""
    if label_map is None or not label_map.any():
        return fallback
    if compose.looks_worn(label_map, footwear=True):
        shoes = np.isin(label_map, SHOE_IDS)
        return shoes if shoes.any() else fallback
    return lone_item_mask(label_map, footwear=True)


def build_cutout(
    image: Image.Image,
    *,
    garment_mask: np.ndarray | None,
    label_map: np.ndarray | None,
    garment_core: np.ndarray | None = None,
    foreground: np.ndarray | None = None,
    matter: BiRefNetMatter | None = None,
    footwear: bool = False,
    jewelry: bool = False,
) -> CutoutResult:
    """The cutout saved to the closet, cropped to the garment with a little padding.

    `foreground` is SegFormer's "not background" map (Localization.foreground).
    Raises CutoutFailed instead of returning scraps.
    """
    if footwear:
        garment_mask = shoe_mask(label_map, garment_mask)
        garment_core = garment_mask
    working = limit_side(image.convert("RGB"))
    matter = matter or shared_matter()

    def finish(matte: np.ndarray, method: str) -> CutoutResult | None:
        rgba, warnings = compose_cutout(
            working, matte, garment_mask, label_map, garment_core, footwear=footwear, dust=not jewelry
        )
        if "no_garment" in warnings or _is_scraps(rgba, garment_mask, worn="worn" in warnings):
            return None
        alpha = np.asarray(rgba, dtype=np.float32)[..., 3] / 255.0
        return CutoutResult(crop_to_alpha(rgba, pad_ratio=CROP_PADDING), method, warnings, make_source(working, alpha))

    if matter.ready():
        try:
            matte = matter.predict(working)
            if footwear and garment_mask is not None:
                shoes = compose.resize_mask(garment_mask.astype(bool), working.size)
                matte = add_missed_shoe(matter, working, matte, shoes)
            result = finish(matte, matter.model_name)
            if result is not None:
                return result
            log("BiRefNet lost most of the garment; using SegFormer's outline.")
        except Exception as error:  # noqa: BLE001 - never fail a save over the matte
            log(f"BiRefNet failed, using SegFormer's outline: {error}")

    if foreground is not None and is_faint(foreground):
        raise CutoutFailed("SegFormer sees no clear item in this photo.")
    if foreground is None:
        mask = garment_mask if garment_mask is not None else _plain_mask(working)
        if mask is None:
            raise CutoutFailed("Nothing says where the item is.")
        foreground = foreground_from_mask(compose.resize_mask(mask.astype(bool), working.size))
    result = finish(outline_matte(working, foreground), OUTLINE)
    if result is None:
        raise CutoutFailed("Only scraps of the item were left.")
    return result


def _plain_mask(image: Image.Image) -> np.ndarray | None:
    from inference.plain_item import find_plain_item

    found = find_plain_item(image)
    return None if found is None else found.mask


def _is_scraps(rgba: Image.Image, garment_mask: np.ndarray | None, *, worn: bool) -> bool:
    kept = float((np.asarray(rgba)[..., 3] >= 128).mean())
    if kept < MIN_SHARE_OF_PHOTO:
        return True
    # On a person the mask also covers arms and legs, which are cut on purpose.
    return garment_mask is not None and not worn and kept < MIN_SHARE_OF_ITEM * float(garment_mask.astype(bool).mean())
