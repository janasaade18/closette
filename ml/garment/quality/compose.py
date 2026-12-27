"""Image math for closet cutouts: no models, only numpy and Pillow.

The matte (alpha) comes from BiRefNet, which draws precise garment edges.
SegFormer only decides WHICH object is the garment. This module combines the
two, cleans the edge colours and checks whether the photo should be retaken.
"""

from __future__ import annotations

import numpy as np
from PIL import Image

# ---------------------------------------------------------------- filters


def _blur_axis(values: np.ndarray, radius: int, axis: int) -> np.ndarray:
    length = values.shape[axis]
    cumulative = np.cumsum(values, axis=axis, dtype=np.float64)
    pad_shape = list(values.shape)
    pad_shape[axis] = 1
    cumulative = np.concatenate([np.zeros(pad_shape), cumulative], axis=axis)
    index = np.arange(length)
    low = np.clip(index - radius, 0, length)
    high = np.clip(index + radius + 1, 0, length)
    sums = np.take(cumulative, high, axis=axis) - np.take(cumulative, low, axis=axis)
    counts_shape = [1] * values.ndim
    counts_shape[axis] = length
    counts = (high - low).reshape(counts_shape)
    return (sums / counts).astype(np.float32)


def box_blur(values: np.ndarray, radius: int) -> np.ndarray:
    """Mean over a (2r+1) square window, edges normalised. Works on HxW or HxWxC."""
    values = values.astype(np.float32, copy=False)
    if radius < 1:
        return values.copy()
    return _blur_axis(_blur_axis(values, radius, 0), radius, 1)


def guided_filter(guide: np.ndarray, source: np.ndarray, radius: int, eps: float) -> np.ndarray:
    """He et al. guided filter: makes `source` follow the edges in `guide` (both HxW, 0..1)."""
    mean_guide = box_blur(guide, radius)
    mean_source = box_blur(source, radius)
    covariance = box_blur(guide * source, radius) - mean_guide * mean_source
    variance = box_blur(guide * guide, radius) - mean_guide * mean_guide
    a = covariance / (variance + eps)
    b = mean_source - a * mean_guide
    return box_blur(a, radius) * guide + box_blur(b, radius)


def dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    """Square dilation of a boolean mask."""
    if radius < 1:
        return mask.astype(bool)
    return box_blur(mask.astype(np.float32), radius) > 1e-6


# ---------------------------------------------------------------- foreground colour


def _blur_fusion(image, foreground, background, alpha, radius):
    a = alpha[..., None]
    blurred_alpha = box_blur(a, radius)
    blurred_fa = box_blur(foreground * a, radius) / (blurred_alpha + 1e-5)
    blurred_b1a = box_blur(background * (1 - a), radius) / ((1 - blurred_alpha) + 1e-5)
    foreground = blurred_fa + a * (image - a * blurred_fa - (1 - a) * blurred_b1a)
    return np.clip(foreground, 0.0, 1.0), blurred_b1a


def estimate_foreground(image: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    """Garment colour at every pixel, with the background colour removed from soft edges.

    Forte & Pitie, "Approximate Fast Foreground Colour Estimation" (ICIP 2021).
    `image` is HxWx3 in 0..1, `alpha` HxW in 0..1. Fully opaque pixels keep their colour.
    """
    short_side = min(alpha.shape)
    large = max(8, int(round(90 * short_side / 1024)))
    small = max(2, int(round(6 * short_side / 1024)))
    foreground, background = _blur_fusion(image, image, image, alpha, large)
    foreground, _ = _blur_fusion(image, foreground, background, alpha, small)
    return foreground


# ---------------------------------------------------------------- components


def resize_mask(mask: np.ndarray, size: tuple[int, int]) -> np.ndarray:
    """Nearest-neighbour resize of a boolean or label mask. `size` is (width, height)."""
    if mask.shape[::-1] == size:
        return mask
    image = Image.fromarray(mask.astype(np.uint8) * (255 if mask.dtype == bool else 1))
    resized = np.asarray(image.resize(size, Image.Resampling.NEAREST))
    return resized > 0 if mask.dtype == bool else resized


def label_components(binary: np.ndarray) -> tuple[np.ndarray, int]:
    """8-connected labelling. 0 is background, components are 1..count.

    Works on whole runs of pixels instead of single ones, so a full-size photo
    takes milliseconds.
    """
    height, width = binary.shape
    edges = np.diff(np.pad(binary.astype(np.int8), ((0, 0), (1, 1))), axis=1)
    rows, starts = np.nonzero(edges == 1)
    ends = np.nonzero(edges == -1)[1]  # exclusive
    parent = list(range(len(rows)))

    def root(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    first_of_row = np.searchsorted(rows, np.arange(height + 1))
    start_list, end_list = starts.tolist(), ends.tolist()
    for row in range(1, height):
        above, above_end = int(first_of_row[row - 1]), int(first_of_row[row])
        here, here_end = above_end, int(first_of_row[row + 1])
        while above < above_end and here < here_end:
            # Runs that overlap, or touch at a corner, are the same piece.
            if start_list[above] <= end_list[here] and start_list[here] <= end_list[above]:
                first, second = sorted((root(above), root(here)))
                parent[second] = first
            if end_list[above] < end_list[here]:
                above += 1
            else:
                here += 1

    labels = np.zeros((height, width), dtype=np.int32)
    numbers: dict[int, int] = {}
    for index, row in enumerate(rows.tolist()):
        number = numbers.setdefault(root(index), len(numbers) + 1)
        labels[row, start_list[index] : end_list[index]] = number
    return labels, len(numbers)


# Of the largest piece. A lace end or a loose button is larger than this.
DUST = 0.003


def drop_dust(alpha: np.ndarray, spare: np.ndarray | None = None) -> np.ndarray:
    """The cutout without tiny loose specks.

    A speck far from a dress is hard to see, but the crop has to include it, and
    then the dress shows at half its size on every outfit. Pieces that touch
    `spare` stay, whatever their size.
    """
    labels, count = label_components(alpha > 0.04)
    if count < 2:
        return alpha
    weights = np.bincount(labels.ravel(), weights=alpha.ravel(), minlength=count + 1)
    weights[0] = 0.0
    dust = weights < DUST * weights.max()
    dust[0] = False
    if spare is not None and spare.any():
        dust[np.unique(labels[spare])] = False
    if not dust.any():
        return alpha
    return np.where(dust[labels], 0.0, alpha).astype(alpha.dtype)


# Two shoes of a pair: similar size (one may be seen side-on) and similar colours.
PAIR_SIZE_RATIO = 0.4
PAIR_COLOUR_GAP = 0.15


def _small_grid(shape: tuple[int, int], max_side: int = 320) -> tuple[int, int]:
    height, width = shape
    scale = min(1.0, max_side / max(height, width))
    return max(1, int(round(width * scale))), max(1, int(round(height * scale)))


def _matching_shoe(
    labels: np.ndarray, areas: np.ndarray, shoe: int, rgb: np.ndarray, grid: tuple[int, int]
) -> int | None:
    """The component that looks like the other shoe of the pair, or None."""
    small = np.asarray(
        Image.fromarray((np.clip(rgb, 0, 1) * 255).astype(np.uint8)).resize(grid, Image.Resampling.BILINEAR),
        dtype=np.float32,
    ) / 255.0

    def colours(index: int) -> np.ndarray:
        return palette(small[labels == index])

    reference = colours(shoe)
    best, best_gap = None, PAIR_COLOUR_GAP
    for index in range(1, len(areas)):
        if index == shoe or not PAIR_SIZE_RATIO <= areas[index] / areas[shoe] <= 1 / PAIR_SIZE_RATIO:
            continue
        other = colours(index)
        # Mean palette distance in both directions, so one shared colour isn't enough.
        gap = 0.5 * (
            np.sqrt(_nearest_distance(reference, other)).mean() + np.sqrt(_nearest_distance(other, reference)).mean()
        )
        if gap < best_gap:
            best, best_gap = index, gap
    return best


def select_components(
    alpha: np.ndarray,
    garment: np.ndarray | None,
    *,
    min_share_of_largest: float = 0.05,
    pair_rgb: np.ndarray | None = None,
) -> np.ndarray:
    """Keep the matte's pieces that are the garment.

    Pass `pair_rgb` (the photo, 0..1) for footwear: when only one shoe was
    recognised, the piece that matches it in size and colour is kept too.

    With a SegFormer garment mask, a piece is kept when it overlaps the garment,
    so a sleeve SegFormer missed still comes along with its body. Without one,
    every piece at least `min_share_of_largest` of the biggest is kept (both
    shoes of a pair, a bag and its strap). Returns a 0..1 keep map.
    """
    height, width = alpha.shape
    grid = _small_grid(alpha.shape)
    small_alpha = np.asarray(
        Image.fromarray((np.clip(alpha, 0, 1) * 255).astype(np.uint8)).resize(grid, Image.Resampling.BILINEAR)
    )
    solid = small_alpha >= 128
    if not solid.any():
        return np.zeros_like(alpha, dtype=np.float32)

    labels, count = label_components(solid)
    areas = np.bincount(labels.ravel(), minlength=count + 1)
    areas[0] = 0
    keep = np.zeros(count + 1, dtype=bool)

    if garment is not None and garment.any():
        small_garment = resize_mask(garment.astype(bool), grid)
        reach = dilate(small_garment, max(1, int(round(0.02 * min(grid)))))
        overlap = np.bincount(labels[reach].ravel(), minlength=count + 1)
        overlap[0] = 0
        garment_total = max(1, int(small_garment.sum()))
        keep = (overlap >= 0.10 * np.maximum(areas, 1)) | (overlap >= 0.20 * garment_total)
        keep[0] = False

    if not keep.any():
        keep = areas >= min_share_of_largest * areas.max()
        keep[0] = False
    elif pair_rgb is not None and keep.sum() == 1:
        partner = _matching_shoe(labels, areas, int(np.flatnonzero(keep)[0]), pair_rgb, grid)
        if partner:
            keep[partner] = True

    small_keep = keep[labels]
    # Grow a little before upscaling so the full-resolution soft edge is not clipped.
    small_keep = dilate(small_keep, 1)
    full = Image.fromarray(small_keep.astype(np.uint8) * 255).resize((width, height), Image.Resampling.BILINEAR)
    return np.asarray(full, dtype=np.float32) / 255.0


# ---------------------------------------------------------------- worn garments


def erode(mask: np.ndarray, radius: int) -> np.ndarray:
    return ~dilate(~mask.astype(bool), radius)


def palette(pixels: np.ndarray, k: int = 4, iterations: int = 8, max_samples: int = 6000) -> np.ndarray:
    """A few representative colours (k-means), deterministic."""
    if len(pixels) > max_samples:
        step = len(pixels) // max_samples
        pixels = pixels[::step][:max_samples]
    k = max(1, min(k, len(pixels)))
    order = np.argsort(pixels.sum(axis=1))
    centres = pixels[order[np.linspace(0, len(pixels) - 1, k).astype(int)]].astype(np.float32)
    for _ in range(iterations):
        distances = ((pixels[:, None, :] - centres[None, :, :]) ** 2).sum(axis=2)
        nearest = distances.argmin(axis=1)
        for index in range(k):
            members = pixels[nearest == index]
            if len(members):
                centres[index] = members.mean(axis=0)
    return centres


def _nearest_distance(pixels: np.ndarray, centres: np.ndarray) -> np.ndarray:
    return ((pixels[:, None, :] - centres[None, :, :]) ** 2).sum(axis=2).min(axis=1)


# Colours closer than this (0..1 RGB distance) are the same colour plus photo noise.
SAME_COLOUR = 0.12


def refine_to_edges(rgb: np.ndarray, mask: np.ndarray, person: np.ndarray | None = None) -> np.ndarray:
    """Move a coarse SegFormer garment edge onto the real garment edge (0..1 output).

    Inside a band around SegFormer's edge, each pixel goes to the garment or to
    the rest of the person (skin, other clothes) by which colour palette it is
    closer to. A small guided filter then smooths the new edge along the photo.
    """
    mask = mask.astype(bool)
    short_side = min(mask.shape)
    # SegFormer's grid cell is ~2-3% of the short side; the band must cover that error.
    band = max(4, short_side // 40)
    core = erode(mask, band)
    reach = dilate(mask, band)
    other = ~reach if person is None else (~reach & person.astype(bool))

    hard = mask.astype(np.float32)
    if core.sum() >= 50 and other.sum() >= 50:
        garment_colours = palette(rgb[core])
        other_colours = palette(rgb[other])
        uncertain = reach & ~core
        pixels = rgb[uncertain]
        to_garment = _nearest_distance(pixels, garment_colours)
        to_other = _nearest_distance(pixels, other_colours)
        # Only take a pixel away from SegFormer's garment when it is clearly the
        # other colour. When both look alike (black top, black trousers) the
        # comparison is a coin toss and used to bite chunks out of the edge.
        was_garment = mask[uncertain]
        clearly_other = (to_other < 0.5 * to_garment) & (to_garment > SAME_COLOUR**2)
        is_garment = np.where(was_garment, ~clearly_other, to_garment < 0.5 * to_other)
        hard = core.astype(np.float32)
        hard[uncertain] = is_garment.astype(np.float32)

    gray = rgb.mean(axis=2).astype(np.float32)
    smooth = guided_filter(gray, hard, radius=max(2, short_side // 200), eps=1e-3)
    return np.clip((smooth - 0.25) / 0.5, 0.0, 1.0)


# ---------------------------------------------------------------- checks

PERSON_FACE_SHARE = 0.002
PERSON_HAIR_SHARE = 0.005
PERSON_LIMB_SHARE = 0.01
FACE_ID = 11
HAIR_ID = 2
LIMB_IDS = (12, 13, 14, 15)


def looks_worn(label_map: np.ndarray | None, *, footwear: bool = False) -> bool:
    """Is someone wearing the garment?

    A face is enough for clothes. Hair is not: SegFormer often calls a dark shoe
    or strap "Hair", so it only counts next to arms or legs. Footwear always
    needs arms or legs as well, because a printed shoe can pass for a face.
    """
    if label_map is None or label_map.size == 0:
        return False
    total = label_map.size
    face = np.count_nonzero(label_map == FACE_ID) / total >= PERSON_FACE_SHARE
    hair = np.count_nonzero(label_map == HAIR_ID) / total >= PERSON_HAIR_SHARE
    limbs = np.count_nonzero(np.isin(label_map, LIMB_IDS)) / total >= PERSON_LIMB_SHARE
    if footwear:
        return (face or hair) and limbs
    return face or (hair and limbs)


def assess(alpha: np.ndarray, *, worn: bool) -> list[str]:
    """Reasons to suggest a retake. Empty when the cutout looks clean."""
    warnings: list[str] = []
    solid = alpha >= 0.5
    solid_area = int(solid.sum())
    if solid_area == 0:
        return ["no_garment"]

    sides = (solid[0, :], solid[-1, :], solid[:, 0], solid[:, -1])
    if max(side.mean() for side in sides) > 0.12:
        warnings.append("cut_off")

    uncertain = int(((alpha > 0.1) & (alpha < 0.9)).sum())
    if uncertain > 0.30 * solid_area:
        warnings.append("busy_background")

    if worn:
        warnings.append("worn")
    return warnings


# ---------------------------------------------------------------- output


def to_rgba(foreground: np.ndarray, alpha: np.ndarray) -> Image.Image:
    rgb = (np.clip(foreground, 0, 1) * 255 + 0.5).astype(np.uint8)
    a = (np.clip(alpha, 0, 1) * 255 + 0.5).astype(np.uint8)
    # Fully transparent pixels carry no colour, which keeps PNGs small and clean.
    rgb[a == 0] = 0
    return Image.fromarray(np.dstack([rgb, a]), mode="RGBA")
