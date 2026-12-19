"""Shared garment crop, mask-cleaning, fabric-patch, and structural guards.

Both pattern and texture classifiers use this so background pixels inside a
loose bounding box cannot vote for fake prints or fabrics, and so texture
scoring can inspect pure interior fabric free of garment silhouette cues.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageFilter

# Crops where less than 15% of the box is garment foreground are mostly
# background; abstaining avoids letting walls, rugs, or floors vote.
MIN_FOREGROUND_RATIO = 0.15


@dataclass(frozen=True)
class PreparedCrop:
    image: Image.Image
    masked: bool
    foreground_ratio: float
    mostly_background: bool
    mask_crop: np.ndarray | None
    fabric_patch: Image.Image | None = None


def box_crop(image: Image.Image, box: list[float] | None) -> Image.Image:
    crop = image.convert("RGB")
    if not box:
        return crop
    x1, y1, x2, y2 = _clamp_box(box, crop.width, crop.height)
    return crop.crop((x1, y1, x2, y2))


def prepare_garment_crop(
    image: Image.Image,
    *,
    box: list[float] | None = None,
    mask: np.ndarray | None = None,
    min_foreground_ratio: float = MIN_FOREGROUND_RATIO,
) -> PreparedCrop:
    """Crop to the box, fill non-garment pixels, and extract an interior fabric patch."""
    rgb_img = image.convert("RGB")
    if box:
        x1, y1, x2, y2 = _clamp_box(box, rgb_img.width, rgb_img.height)
        crop = rgb_img.crop((x1, y1, x2, y2))
    else:
        x1, y1, x2, y2 = 0, 0, rgb_img.width, rgb_img.height
        crop = rgb_img

    if mask is None:
        return PreparedCrop(
            image=crop,
            masked=False,
            foreground_ratio=1.0,
            mostly_background=False,
            mask_crop=None,
            fabric_patch=_center_patch(crop),
        )

    mask_arr = np.asarray(mask) > 0
    if box and mask_arr.shape[:2] == (rgb_img.height, rgb_img.width):
        mask_arr = mask_arr[y1:y2, x1:x2]
    if mask_arr.shape[:2] != (crop.height, crop.width):
        mask_img = Image.fromarray(mask_arr.astype(np.uint8) * 255)
        mask_img = mask_img.resize(crop.size, Image.Resampling.NEAREST)
        mask_arr = np.asarray(mask_img) > 0

    fg_ratio = float(mask_arr.mean()) if mask_arr.size else 0.0
    if fg_ratio < min_foreground_ratio or not mask_arr.any():
        return PreparedCrop(
            image=crop,
            masked=True,
            foreground_ratio=round(fg_ratio, 3),
            mostly_background=True,
            mask_crop=mask_arr,
            fabric_patch=None,
        )

    # Slightly erode the mask on larger crops to trim background bleed at the
    # garment edge (e.g. patterned rugs or tiled walls behind a hanger).
    clean_mask = mask_arr
    if min(crop.width, crop.height) >= 48:
        eroded_img = Image.fromarray(mask_arr.astype(np.uint8) * 255).filter(
            ImageFilter.MinFilter(5)
        )
        eroded = np.asarray(eroded_img) > 0
        if eroded.any() and float(eroded.mean()) >= min_foreground_ratio * 0.5:
            clean_mask = eroded

    rgb = np.asarray(crop, dtype=np.float32).copy()
    fill = rgb[clean_mask].mean(axis=0)
    rgb[~clean_mask] = fill
    masked_image = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8))
    patch = extract_interior_fabric_patch(crop, clean_mask)
    return PreparedCrop(
        image=masked_image,
        masked=True,
        foreground_ratio=round(fg_ratio, 3),
        mostly_background=False,
        mask_crop=clean_mask,
        fabric_patch=patch,
    )


def extract_interior_fabric_patch(
    crop: Image.Image,
    mask_crop: np.ndarray,
    *,
    min_purity: float = 0.90,
) -> Image.Image | None:
    """Find the largest square window inside the garment mask with high foreground purity.

    Gives texture classification a silhouette-free view of the actual weave,
    surface, and sheen without collars, hems, or background fill.
    """
    h, w = mask_crop.shape[:2]
    if min(h, w) < 32 or not mask_crop.any():
        return None

    grid = 64
    small_mask = (
        np.asarray(
            Image.fromarray(mask_crop.astype(np.uint8) * 255).resize(
                (grid, grid), Image.Resampling.NEAREST
            )
        )
        > 0
    )
    # 2D prefix sum for O(1) window foreground density queries.
    integral = np.zeros((grid + 1, grid + 1), dtype=np.int32)
    integral[1:, 1:] = small_mask.astype(np.int32).cumsum(axis=0).cumsum(axis=1)

    best_box: tuple[int, int, int, int] | None = None
    for side in range(int(grid * 0.72), int(grid * 0.22), -2):
        # Sum over every side x side square in one vectorized slice.
        sums = (
            integral[side:, side:]
            - integral[:-side, side:]
            - integral[side:, :-side]
            + integral[:-side, :-side]
        )
        max_sum = int(sums.max())
        if max_sum >= int(side * side * min_purity):
            # Prefer the highest-purity square closest to the center.
            ys, xs = np.where(sums == max_sum)
            cy_target = (grid - side) / 2.0
            cx_target = (grid - side) / 2.0
            dist2 = (ys - cy_target) ** 2 + (xs - cx_target) ** 2
            pick = int(np.argmin(dist2))
            gy, gx = int(ys[pick]), int(xs[pick])
            x1 = int(round(gx * w / grid))
            y1 = int(round(gy * h / grid))
            x2 = int(round((gx + side) * w / grid))
            y2 = int(round((gy + side) * h / grid))
            if (x2 - x1) >= 24 and (y2 - y1) >= 24:
                best_box = (x1, y1, x2, y2)
                break

    if best_box is None:
        return None
    return crop.crop(best_box)


def _center_patch(crop: Image.Image) -> Image.Image | None:
    if min(crop.width, crop.height) < 64:
        return None
    side = int(min(crop.width, crop.height) * 0.55)
    cx, cy = crop.width // 2, crop.height // 2
    half = side // 2
    return crop.crop((cx - half, cy - half, cx + half, cy + half))


def is_uniform_fabric(
    crop: Image.Image,
    mask_crop: np.ndarray | None = None,
) -> bool:
    """True when the foreground shows very low color/luminance variation.

    Used to prevent smooth folded solid garments (e.g. a white turtleneck with
    neck folds) from being labelled as striped, plaid, or floral.
    """
    small = crop.convert("RGB").resize((96, 96), Image.Resampling.BILINEAR)
    blurred = small.filter(ImageFilter.GaussianBlur(radius=1.5))
    rgb = np.asarray(blurred, dtype=np.float32)
    gray = rgb.mean(axis=2)

    fg = _small_fg_mask(mask_crop, 96)
    if int(fg.sum()) < 25:
        return False

    fg_rgb = rgb[fg]
    rgb_std = float(fg_rgb.std(axis=0).mean())
    gx = np.abs(np.diff(gray, axis=1))
    gy = np.abs(np.diff(gray, axis=0))
    fg_x = fg[:, 1:] & fg[:, :-1]
    fg_y = fg[1:, :] & fg[:-1, :]
    grad_x = float(gx[fg_x].mean()) if fg_x.any() else 0.0
    grad_y = float(gy[fg_y].mean()) if fg_y.any() else 0.0
    grad = grad_x + grad_y

    return grad < 6.5 and rgb_std < 38.0


def has_multiple_color_blocks(
    crop: Image.Image,
    mask_crop: np.ndarray | None = None,
) -> bool:
    """True when foreground pixels contain >=2 substantial, genuinely distinct color regions.

    Prevents solid open jackets/cardigans (with a contrasting zipper, lapel shadow,
    or small peek of an inner shirt) from being mislabelled as `color_block`.
    Uses brightness-normalized chromaticity + large luminance separation so lighting
    shadows on a single-color garment do not look like a second color block.
    """
    small = crop.convert("RGB").resize((64, 64), Image.Resampling.BILINEAR)
    blurred = small.filter(ImageFilter.GaussianBlur(radius=2.0))
    rgb = np.asarray(blurred, dtype=np.float32)
    fg = _small_fg_mask(mask_crop, 64)
    # Erode slightly more so seam/border pixels at the edge of an open jacket don't vote.
    fg_img = Image.fromarray(fg.astype(np.uint8) * 255).filter(ImageFilter.MinFilter(3))
    fg_inner = np.asarray(fg_img) > 0
    if int(fg_inner.sum()) >= 50:
        fg = fg_inner

    pixels = rgb[fg]
    if len(pixels) < 50:
        return False

    # Fast 2-cluster split via PCA principal axis on RGB pixels.
    mean = pixels.mean(axis=0)
    centered = pixels - mean
    cov = (centered.T @ centered) / max(1, len(pixels))
    eigvals, eigvecs = np.linalg.eigh(cov)
    axis = eigvecs[:, -1]
    proj = centered @ axis
    split = proj >= 0.0
    frac_hi = float(split.mean())
    frac_lo = 1.0 - frac_hi
    if min(frac_hi, frac_lo) < 0.16:
        return False

    c1 = pixels[split].mean(axis=0)
    c2 = pixels[~split].mean(axis=0)
    rgb_dist = float(np.linalg.norm(c1 - c2))

    # Measure chromaticity difference (lighting-invariant) vs. pure brightness shading.
    n1 = c1 / (float(c1.sum()) + 1e-5)
    n2 = c2 / (float(c2.sum()) + 1e-5)
    chroma_dist = float(np.linalg.norm(n1 - n2))

    # Either a clear hue/color jump OR a stark black-vs-white panel contrast.
    return (chroma_dist >= 0.10 and rgb_dist >= 55.0) or rgb_dist >= 115.0


def _small_fg_mask(mask_crop: np.ndarray | None, size: int) -> np.ndarray:
    if mask_crop is not None and mask_crop.any():
        m_img = Image.fromarray(mask_crop.astype(np.uint8) * 255).resize(
            (size, size), Image.Resampling.NEAREST
        )
        return np.asarray(m_img) > 0
    return np.ones((size, size), dtype=bool)


def _clamp_box(
    box: list[float], width: int, height: int
) -> tuple[int, int, int, int]:
    x1, y1, x2, y2 = (int(value) for value in box)
    x1 = max(0, min(x1, max(0, width - 1)))
    y1 = max(0, min(y1, max(0, height - 1)))
    x2 = max(x1 + 1, min(x2, width))
    y2 = max(y1 + 1, min(y2, height))
    return x1, y1, x2, y2
