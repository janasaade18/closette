"""RGBA cutout from a SegFormer clothes mask.

Phone photos are messy: skin, walls, and neighboring garments leak into the
mask. This pipeline keeps one fabric piece, softens edges, and crops to a
clean square transparent PNG for the closet.
"""

from __future__ import annotations

from collections import deque

import numpy as np
from PIL import Image, ImageFilter


def rgba_cutout(
    image: Image.Image,
    mask: np.ndarray | None,
    *,
    box: list[float] | None = None,
    crop: bool = True,
    pad_ratio: float = 0.08,
    square: bool = True,
    label_map: np.ndarray | None = None,
    primary_label: str | None = None,
) -> Image.Image:
    """Transparent outside the garment with soft, filled edges."""
    rgb = image.convert("RGB")
    width, height = rgb.size
    rgb_array = np.asarray(rgb)

    if mask is not None:
        binary = np.asarray(mask) > 0
        if binary.shape != (height, width):
            resized = Image.fromarray(binary.astype(np.uint8) * 255)
            resized = resized.resize((width, height), Image.Resampling.BILINEAR)
            binary = np.asarray(resized) >= 128
        if label_map is not None and primary_label:
            binary = recover_fabric_limbs(
                rgb_array, binary, label_map, primary_label
            )
            binary = strip_body_and_other_clothes(
                binary, label_map, primary_label
            )
        binary = refine_garment_mask(binary, box=box)
        binary = drop_skin_fringe(rgb_array, binary)
        binary = reject_background_bleed(rgb_array, binary)
        if not binary.any() and mask is not None:
            binary = refine_garment_mask(np.asarray(mask) > 0, box=box)
            binary = drop_skin_fringe(rgb_array, binary)
        alpha = soft_alpha(binary)
    elif box is not None and len(box) == 4:
        alpha = np.zeros((height, width), dtype=np.uint8)
        x1, y1, x2, y2 = (int(value) for value in box)
        x1 = max(0, min(x1, width - 1))
        y1 = max(0, min(y1, height - 1))
        x2 = max(x1 + 1, min(x2, width))
        y2 = max(y1 + 1, min(y2, height))
        alpha[y1:y2, x1:x2] = 255
        alpha = soft_alpha(alpha > 0, feather=max(2, min(height, width) // 120))
    else:
        alpha = np.full((height, width), 255, dtype=np.uint8)

    rgba = Image.fromarray(np.dstack([rgb_array, alpha]), mode="RGBA")
    rgba = decontaminate_edge_colors(rgba)
    if crop:
        return crop_to_alpha(rgba, pad_ratio=pad_ratio, square=square)
    return rgba


def recover_fabric_limbs(
    rgb: np.ndarray,
    binary: np.ndarray,
    label_map: np.ndarray,
    primary_label: str,
) -> np.ndarray:
    """Add sleeve/leg fabric SegFormer painted as limbs — never bare skin."""
    if label_map.shape != binary.shape:
        return binary
    try:
        from inference.localize import limb_ids_for
    except ImportError:
        return binary

    limb_ids = limb_ids_for(primary_label)
    if not limb_ids:
        return binary

    limbs = np.isin(label_map, limb_ids)
    if not limbs.any() or not binary.any():
        return binary

    touch = Image.fromarray(binary.astype(np.uint8) * 255).filter(
        ImageFilter.MaxFilter(7)
    )
    near_fabric = np.asarray(touch) > 0
    fabric_limbs = limbs & near_fabric & ~skin_mask(rgb)
    if not fabric_limbs.any():
        return binary
    return binary | fabric_limbs


def strip_body_and_other_clothes(
    binary: np.ndarray,
    label_map: np.ndarray,
    primary_label: str,
) -> np.ndarray:
    """Remove face/hair and every other garment class from the mask."""
    if label_map.shape != binary.shape or not binary.any():
        return binary
    try:
        from inference.localize import (
            CUTOUT_LABELS,
            EXPECTED_LABELS,
            GARMENT_LABELS,
            SHOE_LABELS,
        )
    except ImportError:
        return binary

    primary_names = set(CUTOUT_LABELS.get(primary_label, {primary_label}))
    if primary_label in SHOE_LABELS:
        primary_names = set(SHOE_LABELS)

    hard_drop = [
        index
        for index, label in EXPECTED_LABELS.items()
        if label in {"Hair", "Face", "Background"}
        or (label in GARMENT_LABELS and label not in primary_names)
    ]
    if not hard_drop:
        return binary
    cleaned = binary & ~np.isin(label_map, hard_drop)
    return cleaned if cleaned.any() else binary


def drop_skin_fringe(rgb: np.ndarray, binary: np.ndarray) -> np.ndarray:
    """Remove bare-skin pixels while keeping fabric."""
    if rgb.ndim != 3 or binary.shape != rgb.shape[:2] or not binary.any():
        return binary

    skin = skin_mask(rgb)
    if not skin.any():
        return binary

    skin_grow = Image.fromarray(skin.astype(np.uint8) * 255).filter(
        ImageFilter.MaxFilter(3)
    )
    skin_expanded = np.asarray(skin_grow) > 0

    core = Image.fromarray(binary.astype(np.uint8) * 255).filter(
        ImageFilter.MinFilter(5)
    )
    core_mask = np.asarray(core) > 0
    if not core_mask.any():
        core_mask = binary & ~skin_expanded

    kept = (core_mask & ~skin_expanded) | (binary & ~skin_expanded)
    if not kept.any():
        return binary & ~skin
    return keep_largest_component(kept)


def skin_mask(rgb: np.ndarray) -> np.ndarray:
    """Cheap RGB skin detector for closet cutouts."""
    r = rgb[:, :, 0].astype(np.int16)
    g = rgb[:, :, 1].astype(np.int16)
    b = rgb[:, :, 2].astype(np.int16)
    return (
        (r > 90)
        & (g > 35)
        & (b > 15)
        & (r > g)
        & (r > b)
        & ((r - g) > 12)
        & ((r - b) > 18)
        & ((r - g) > (b // 6))
    )


def reject_background_bleed(rgb: np.ndarray, binary: np.ndarray) -> np.ndarray:
    """Drop fringe pixels that look like the room, not the garment."""
    if rgb.ndim != 3 or binary.shape != rgb.shape[:2] or not binary.any():
        return binary

    height, width = binary.shape
    border = max(2, min(height, width) // 20)
    border_mask = np.zeros((height, width), dtype=bool)
    border_mask[:border, :] = True
    border_mask[-border:, :] = True
    border_mask[:, :border] = True
    border_mask[:, -border:] = True
    exterior = border_mask & ~binary
    if exterior.any():
        bg_samples = rgb[exterior]
    else:
        bg_samples = np.concatenate(
            [
                rgb[:border, :, :].reshape(-1, 3),
                rgb[-border:, :, :].reshape(-1, 3),
                rgb[:, :border, :].reshape(-1, 3),
                rgb[:, -border:, :].reshape(-1, 3),
            ],
            axis=0,
        )

    if bg_samples.size == 0:
        return binary

    bg_mean = bg_samples.mean(axis=0).astype(np.float32)
    core = Image.fromarray(binary.astype(np.uint8) * 255).filter(
        ImageFilter.MinFilter(7)
    )
    core_mask = np.asarray(core) > 0
    if not core_mask.any():
        return binary

    fabric_mean = rgb[core_mask].astype(np.float32).mean(axis=0)
    fringe = binary & ~core_mask
    if not fringe.any():
        return binary

    fringe_rgb = rgb[fringe].astype(np.float32)
    dist_bg = np.linalg.norm(fringe_rgb - bg_mean, axis=1)
    dist_fabric = np.linalg.norm(fringe_rgb - fabric_mean, axis=1)
    keep_fringe = dist_fabric <= (dist_bg * 0.92 + 8.0)

    cleaned = core_mask.copy()
    fringe_coords = np.argwhere(fringe)
    for keep, (y, x) in zip(keep_fringe, fringe_coords):
        if keep:
            cleaned[y, x] = True

    if not cleaned.any():
        return binary
    return keep_largest_component(cleaned)


def decontaminate_edge_colors(image: Image.Image) -> Image.Image:
    """Pull semi-transparent edge RGB toward the opaque garment interior."""
    rgba = np.asarray(image.convert("RGBA")).copy()
    alpha = rgba[:, :, 3]
    solid = alpha >= 240
    soft = (alpha > 12) & (alpha < 240)
    if not solid.any() or not soft.any():
        rgba[alpha < 16, 3] = 0
        return Image.fromarray(rgba, mode="RGBA")

    solid_rgb = rgba[:, :, :3].copy()
    solid_rgb[~solid] = 0
    carried = Image.fromarray(solid_rgb)
    carried_a = Image.fromarray((solid.astype(np.uint8) * 255))
    for _ in range(6):
        carried = carried.filter(ImageFilter.MaxFilter(3))
        carried_a = carried_a.filter(ImageFilter.MaxFilter(3))
    filled = np.asarray(carried)
    filled_ok = np.asarray(carried_a) > 0

    ys, xs = np.where(soft & filled_ok)
    if ys.size:
        a = alpha[ys, xs].astype(np.float32) / 255.0
        mix = np.clip((1.0 - a) * 0.85, 0.15, 0.9)[:, None]
        edge = rgba[ys, xs, :3].astype(np.float32)
        interior = filled[ys, xs].astype(np.float32)
        rgba[ys, xs, :3] = np.clip(
            edge * (1.0 - mix) + interior * mix, 0, 255
        ).astype(np.uint8)

    rgba[alpha < 16, 3] = 0
    return Image.fromarray(rgba, mode="RGBA")


def crop_to_alpha(
    image: Image.Image,
    *,
    pad_ratio: float = 0.08,
    square: bool = True,
) -> Image.Image:
    """Trim empty transparency; optionally center on a square canvas."""
    rgba = image.convert("RGBA")
    alpha = np.asarray(rgba)[:, :, 3]
    ys, xs = np.where(alpha > 10)
    if ys.size == 0 or xs.size == 0:
        return rgba

    width, height = rgba.size
    x1, x2 = int(xs.min()), int(xs.max()) + 1
    y1, y2 = int(ys.min()), int(ys.max()) + 1
    box_w = max(1, x2 - x1)
    box_h = max(1, y2 - y1)
    pad_x = int(round(box_w * pad_ratio))
    pad_y = int(round(box_h * pad_ratio))
    if pad_ratio > 0:
        pad_x = max(pad_x, 2 if box_w < 64 else 4)
        pad_y = max(pad_y, 2 if box_h < 64 else 4)
    left = max(0, x1 - pad_x)
    top = max(0, y1 - pad_y)
    right = min(width, x2 + pad_x)
    bottom = min(height, y2 + pad_y)
    cropped = rgba.crop((left, top, right, bottom))

    if not square:
        return cropped

    cw, ch = cropped.size
    side = max(cw, ch)
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.paste(cropped, ((side - cw) // 2, (side - ch) // 2), cropped)
    return canvas


def refine_garment_mask(
    binary: np.ndarray,
    *,
    box: list[float] | None = None,
) -> np.ndarray:
    """Keep the main garment silhouette: largest blob, filled holes, gentle close."""
    height, width = binary.shape
    if height < 3 or width < 3 or not binary.any():
        return binary

    short_side = min(height, width)
    working = binary

    if short_side > 512:
        scale = 512 / short_side
        small = Image.fromarray(working.astype(np.uint8) * 255).resize(
            (max(8, int(round(width * scale))), max(8, int(round(height * scale)))),
            Image.Resampling.BILINEAR,
        )
        small_bin = np.asarray(small) >= 128
        small_bin = keep_largest_component(small_bin)
        small_bin = fill_holes(small_bin)
        restored = Image.fromarray(small_bin.astype(np.uint8) * 255).resize(
            (width, height),
            Image.Resampling.BILINEAR,
        )
        working = np.asarray(restored) >= 128
    else:
        working = keep_largest_component(working)
        working = fill_holes(working)

    if short_side >= 24:
        close_radius = max(1, min(4, short_side // 160))
        dilate_radius = max(1, min(2, short_side // 220))
        mask_image = Image.fromarray(working.astype(np.uint8) * 255)
        for _ in range(close_radius):
            mask_image = mask_image.filter(ImageFilter.MaxFilter(3))
        for _ in range(close_radius):
            mask_image = mask_image.filter(ImageFilter.MinFilter(3))
        for _ in range(dilate_radius):
            mask_image = mask_image.filter(ImageFilter.MaxFilter(3))
        working = np.asarray(mask_image) > 0

    if box is not None and len(box) == 4 and working.any():
        x1, y1, x2, y2 = (int(value) for value in box)
        x1 = max(0, min(x1, width - 1))
        y1 = max(0, min(y1, height - 1))
        x2 = max(x1 + 1, min(x2, width))
        y2 = max(y1 + 1, min(y2, height))
        clipped = np.zeros_like(working)
        clipped[y1:y2, x1:x2] = working[y1:y2, x1:x2]
        if clipped.any():
            working = clipped

    return working


def soft_alpha(binary: np.ndarray, *, feather: int | None = None) -> np.ndarray:
    """Feather mask edges so cutouts look soft instead of jagged."""
    height, width = binary.shape
    if feather is None:
        feather = max(2, min(10, min(height, width) // 90))
    if feather < 1 or not binary.any():
        return binary.astype(np.uint8) * 255

    hard = Image.fromarray(binary.astype(np.uint8) * 255)
    blurred = hard.filter(ImageFilter.GaussianBlur(radius=feather))
    values = np.asarray(blurred).astype(np.float32)
    values = np.clip((values - 32.0) * (255.0 / 185.0), 0, 255)
    core = Image.fromarray(binary.astype(np.uint8) * 255).filter(
        ImageFilter.MinFilter(size=max(3, (feather // 2) * 2 + 1)),
    )
    core_mask = np.asarray(core) > 0
    values[core_mask] = 255
    values[values < 16] = 0
    return values.astype(np.uint8)


def keep_largest_component(binary: np.ndarray) -> np.ndarray:
    """Drop speckles; keep the biggest garment blob."""
    height, width = binary.shape
    visited = np.zeros((height, width), dtype=bool)
    best_pixels: list[tuple[int, int]] = []

    for start_y in range(height):
        for start_x in range(width):
            if not binary[start_y, start_x] or visited[start_y, start_x]:
                continue
            stack = deque([(start_y, start_x)])
            visited[start_y, start_x] = True
            pixels = [(start_y, start_x)]
            while stack:
                y, x = stack.pop()
                for ny, nx in (
                    (y - 1, x),
                    (y + 1, x),
                    (y, x - 1),
                    (y, x + 1),
                ):
                    if (
                        0 <= ny < height
                        and 0 <= nx < width
                        and binary[ny, nx]
                        and not visited[ny, nx]
                    ):
                        visited[ny, nx] = True
                        stack.append((ny, nx))
                        pixels.append((ny, nx))
            if len(pixels) > len(best_pixels):
                best_pixels = pixels

    out = np.zeros_like(binary, dtype=bool)
    for y, x in best_pixels:
        out[y, x] = True
    return out


def fill_holes(binary: np.ndarray) -> np.ndarray:
    """Fill enclosed transparent pockets inside the garment."""
    height, width = binary.shape
    background = ~binary
    reachable = np.zeros((height, width), dtype=bool)
    queue: deque[tuple[int, int]] = deque()

    def seed(y: int, x: int) -> None:
        if background[y, x] and not reachable[y, x]:
            reachable[y, x] = True
            queue.append((y, x))

    for x in range(width):
        seed(0, x)
        seed(height - 1, x)
    for y in range(height):
        seed(y, 0)
        seed(y, width - 1)

    while queue:
        y, x = queue.popleft()
        for ny, nx in (
            (y - 1, x),
            (y + 1, x),
            (y, x - 1),
            (y, x + 1),
        ):
            if (
                0 <= ny < height
                and 0 <= nx < width
                and background[ny, nx]
                and not reachable[ny, nx]
            ):
                reachable[ny, nx] = True
                queue.append((ny, nx))

    holes = background & ~reachable
    return binary | holes
