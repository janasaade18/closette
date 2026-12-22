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
old background. If BiRefNet's weights are missing, the old SegFormer cutout
(quality.cutout) is used so saving never breaks.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from PIL import Image

from quality import compose
from quality.cutout import crop_to_alpha, rgba_cutout
from quality.matting import BiRefNetMatter, log, shared_matter

MAX_SIDE = 2048
CROP_PADDING = 0.06
SHOE_IDS = (9, 10)  # SegFormer's Left-shoe and Right-shoe


@dataclass
class CutoutResult:
    image: Image.Image
    method: str
    warnings: list[str] = field(default_factory=list)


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
) -> tuple[Image.Image, list[str]]:
    """Combine a BiRefNet matte with SegFormer's view of the garment. Pure numpy.

    `garment_mask` is SegFormer's garment area including sleeves it labelled as
    arms; `garment_core` is the garment class alone, used for worn photos so
    bare arms and legs are not kept.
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
    """Both shoe classes, or the largest garment class when no shoe was labelled."""
    if label_map is not None:
        shoes = np.isin(label_map, SHOE_IDS)
        if shoes.any():
            return shoes
    return fallback


def build_cutout(
    image: Image.Image,
    *,
    garment_mask: np.ndarray | None,
    label_map: np.ndarray | None,
    garment_core: np.ndarray | None = None,
    box: list[float] | None = None,
    matter: BiRefNetMatter | None = None,
    footwear: bool = False,
) -> CutoutResult:
    """The cutout saved to the closet, cropped to the garment with a little padding."""
    if footwear:
        garment_mask = shoe_mask(label_map, garment_mask)
        garment_core = garment_mask
    matter = matter or shared_matter()
    try_download = getattr(matter, "try_download", None)
    ready = matter.available or bool(try_download and try_download())
    if ready:
        try:
            working = limit_side(image.convert("RGB"))
            matte = matter.predict(working)
            if footwear and garment_mask is not None:
                shoes = compose.resize_mask(garment_mask.astype(bool), working.size)
                matte = add_missed_shoe(matter, working, matte, shoes)
            rgba, warnings = compose_cutout(
                working, matte, garment_mask, label_map, garment_core, footwear=footwear
            )
            if "no_garment" not in warnings:
                return CutoutResult(
                    image=crop_to_alpha(rgba, pad_ratio=CROP_PADDING),
                    method=matter.model_name,
                    warnings=warnings,
                )
            log("BiRefNet found no garment; using the SegFormer cutout.")
        except Exception as error:  # noqa: BLE001 - never fail a save over the matte
            log(f"BiRefNet cutout failed, using the SegFormer cutout: {error}")
    else:
        log(
            f"WARNING: BiRefNet weights not found in {matter.folder}; using the OLD SegFormer cutout. "
            "Run `python prefetch.py --birefnet` in ml/garment."
        )

    return CutoutResult(
        image=rgba_cutout(image, garment_mask, box=box),
        method="segformer-legacy",
        warnings=[],
    )
