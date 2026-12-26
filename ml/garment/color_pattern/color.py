"""The colors of one garment, as a person would name them.

Pixels are clustered with K-Means in CIELAB, then clusters are joined back into
fabrics: light, shadow and shine on one piece of cloth are one color, not
three. Each fabric gets a family and a shade ("green", "lime") from palette.py,
and fabrics in the same family are reported once.
"""

from __future__ import annotations

import numpy as np
from PIL import Image

from palette import FAMILIES

# Lightness counts less than hue when comparing colors, because most lightness
# differences on a garment are light and shadow.
CLUSTER_LIGHTNESS = 0.35
NAME_LIGHTNESS = 0.7
# Clusters this close (after down-weighting lightness) are one fabric.
SAME_FABRIC_DISTANCE = 12.0
# A shadow keeps the fabric's hue and at least this share of its light.
SHADOW_MIN_LIGHT = 0.22
SHADOW_MAX_HUE_SHIFT = 13.0
# Shine is the fabric mixed with white light, and only ever a small part of it.
SHINE_MAX_SHARE = 0.16
SAME_HUE_DEGREES = 20.0
# A second color has to cover this much of the garment to be reported.
MIN_SECOND_COLOR = 0.12
MULTICOLOR_SHARE = 0.18

_SAMPLES = [
    (family, shade, sample)
    for family, shades in FAMILIES.items()
    for shade, samples in shades.items()
    for sample in samples
]


def extract_colors(
    image: Image.Image,
    *,
    box: list[float] | None = None,
    mask: np.ndarray | None = None,
    k: int = 6,
    sample_cap: int = 8000,
) -> dict:
    if k < 5 or k > 8:
        raise ValueError("k must be between 5 and 8")

    crop = _crop(image.convert("RGB"), box)
    pixels = np.asarray(crop, dtype=np.float32)
    if pixels.size == 0 or pixels.shape[0] < 2 or pixels.shape[1] < 2:
        raise ValueError("garment crop is empty")

    flat = pixels.reshape(-1, 3)
    if mask is not None:
        mask_crop = _inner_mask(_crop_mask(mask, box, pixels.shape[0], pixels.shape[1]))
        keep = mask_crop.reshape(-1)
        if int(keep.sum()) >= k:
            flat = flat[keep]

    if len(flat) > sample_cap:
        rng = np.random.default_rng(0)
        flat = flat[rng.choice(len(flat), sample_cap, replace=False)]

    lab = rgb_to_lab(flat / 255.0)
    features = lab * np.array([CLUSTER_LIGHTNESS, 1.0, 1.0])
    labels, _ = kmeans(features, k)

    colors: dict[str, dict] = {}
    for members, share in _fabrics(flat, labels, k):
        rgb = _typical_color(flat[members], lab[members, 0])
        family, shade = name_color(rgb_to_lab(rgb.reshape(1, 3) / 255.0)[0])
        known = colors.get(family)
        if known is None:
            # Largest fabric first, so it names the shade for its family.
            colors[family] = {
                "name": shade,
                "family": family,
                "hex": _hex(rgb),
                "proportion": share,
            }
        else:
            known["proportion"] += share

    ranked = sorted(colors.values(), key=lambda item: item["proportion"], reverse=True)
    kept = ranked[:1] + [c for c in ranked[1:4] if c["proportion"] >= MIN_SECOND_COLOR]
    total = sum(item["proportion"] for item in kept)
    for item in kept:
        item["proportion"] = round(item["proportion"] / total, 4)
    # Fix rounding so proportions sum to 1.
    drift = 1.0 - sum(item["proportion"] for item in kept)
    kept[0]["proportion"] = round(kept[0]["proportion"] + drift, 4)

    return {
        "primary": kept[0],
        "secondary": kept[1:],
        "is_multicolor": len(kept) > 1 and kept[1]["proportion"] >= MULTICOLOR_SHARE,
    }


def name_color(lab: np.ndarray, family: str | None = None) -> tuple[str, str]:
    """(family, shade) of a color. With `family`, the nearest shade inside it."""
    distances = (((_SAMPLE_LAB - lab) * np.array([NAME_LIGHTNESS, 1.0, 1.0])) ** 2).sum(axis=1)
    if family is not None:
        outside = np.array([sample[0] != family for sample in _SAMPLES])
        if outside.all():
            raise ValueError(f"unknown color family {family!r}")
        distances = np.where(outside, np.inf, distances)
    best = _SAMPLES[int(distances.argmin())]
    return best[0], best[1]


def _fabrics(rgb: np.ndarray, labels: np.ndarray, k: int) -> list[tuple[np.ndarray, float]]:
    """Group clusters that are the same cloth in different light, largest first.

    Returns each fabric's pixels and its share of the garment. Shine counts
    towards the share but not the color.
    """
    counts = np.bincount(labels, minlength=k)
    fabrics: list[dict] = []
    for index in np.argsort(counts)[::-1]:
        if counts[index] == 0:
            continue
        members = labels == index
        linear = _to_linear(rgb[members] / 255.0).mean(axis=0)
        home = next((f for f in fabrics if _same_fabric(f["linear"], linear)), None)
        if home is None:
            fabrics.append({"linear": linear, "members": members, "shine": 0})
        else:
            # The fabric keeps its main cluster's color, so joining can't chain
            # from black through grey to white.
            home["members"] = home["members"] | members
    fabrics.sort(key=lambda f: int(f["members"].sum()), reverse=True)

    total = len(rgb)
    kept: list[dict] = []
    for fabric in fabrics:
        size = int(fabric["members"].sum())
        glossy = next((f for f in kept if _is_shine(f["linear"], fabric["linear"])), None)
        if glossy is not None and size <= total * SHINE_MAX_SHARE:
            glossy["shine"] += size
        else:
            kept.append(fabric)
    return [(f["members"], (int(f["members"].sum()) + f["shine"]) / total) for f in kept]


def _same_fabric(a: np.ndarray, b: np.ndarray) -> bool:
    weights = np.array([CLUSTER_LIGHTNESS, 1.0, 1.0])
    lab_a, lab_b = _linear_to_lab(np.stack([a, b]))
    if float(np.linalg.norm((lab_a - lab_b) * weights)) < SAME_FABRIC_DISTANCE:
        return True
    light, dark = (a, b) if a @ _LUMINANCE >= b @ _LUMINANCE else (b, a)
    share = float(dark @ _LUMINANCE) / max(float(light @ _LUMINANCE), 1e-6)
    if share < SHADOW_MIN_LIGHT:
        return False
    # Relight the darker color; a shadow then lands on the lighter one.
    lit, relit = _linear_to_lab(np.stack([light, dark / share]))
    chroma = min(np.hypot(*lit[1:]), np.hypot(*relit[1:]))
    if chroma < 5:
        return False  # Greys all share one hue; only the distance above counts.
    if chroma < 10 and _hue_gap(lit, relit) > SAME_HUE_DEGREES:
        return False
    # Vivid colors move further in CIELAB for the same change in light.
    limit = max(SHADOW_MAX_HUE_SHIFT, 0.35 * chroma)
    return float(np.hypot(*(lit - relit)[1:])) < limit


def _is_shine(fabric: np.ndarray, other: np.ndarray) -> bool:
    """A paler, lighter version of the same hue, like the gloss on leather."""
    base, shine = _linear_to_lab(np.stack([fabric, other]))
    if np.hypot(*base[1:]) < 10 or shine[0] <= base[0]:
        return False
    pale = np.hypot(*shine[1:])
    return bool(pale < np.hypot(*base[1:]) and (pale < 5 or _hue_gap(base, shine) < SAME_HUE_DEGREES))


def _hue_gap(a: np.ndarray, b: np.ndarray) -> float:
    gap = abs(np.degrees(np.arctan2(a[2], a[1]) - np.arctan2(b[2], b[1]))) % 360
    return float(min(gap, 360 - gap))


def _typical_color(rgb: np.ndarray, lightness: np.ndarray) -> np.ndarray:
    """The fabric in ordinary light: skips deep folds and bright shine."""
    # Folds darken a pale fabric; gloss and dust lighten a dark one.
    window = [40, 90] if np.median(lightness) > 35 else [15, 65]
    low, high = np.percentile(lightness, window)
    middle = (lightness >= low) & (lightness <= high)
    return rgb[middle].mean(axis=0) if middle.any() else rgb.mean(axis=0)


_LUMINANCE = np.array([0.2126729, 0.7151522, 0.0721750])


def _to_linear(rgb: np.ndarray) -> np.ndarray:
    return np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)


def rgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    """sRGB float 0–1 → CIELAB. `rgb` shape (N, 3)."""
    return _linear_to_lab(_to_linear(rgb))


def _linear_to_lab(linear: np.ndarray) -> np.ndarray:
    matrix = np.array(
        [
            [0.4124564, 0.3575761, 0.1804375],
            [0.2126729, 0.7151522, 0.0721750],
            [0.0193339, 0.1191920, 0.9503041],
        ],
        dtype=np.float64,
    )
    xyz = linear @ matrix.T
    white = np.array([0.95047, 1.0, 1.08883])
    scaled = xyz / white

    def f(channel: np.ndarray) -> np.ndarray:
        delta = 6 / 29
        return np.where(channel > delta**3, np.cbrt(channel), channel / (3 * delta**2) + 4 / 29)

    f_xyz = f(scaled)
    lightness = 116 * f_xyz[:, 1] - 16
    a_star = 500 * (f_xyz[:, 0] - f_xyz[:, 1])
    b_star = 200 * (f_xyz[:, 1] - f_xyz[:, 2])
    return np.column_stack([lightness, a_star, b_star])


def hex_to_lab(value: str) -> np.ndarray:
    channels = [int(value[i : i + 2], 16) for i in (1, 3, 5)]
    return rgb_to_lab(np.array([channels], dtype=np.float64) / 255.0)[0]


_SAMPLE_LAB = np.array([hex_to_lab(sample) for _, _, sample in _SAMPLES])


def kmeans(features: np.ndarray, k: int, steps: int = 20) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(0)
    # Spread seeds across the sample so a flat color still converges.
    indices = np.linspace(0, len(features) - 1, k, dtype=int)
    rng.shuffle(indices)
    centers = features[indices].astype(np.float64)
    labels = np.zeros(len(features), dtype=np.int32)
    for _ in range(steps):
        distances = ((features[:, None, :] - centers[None, :, :]) ** 2).sum(axis=2)
        labels = distances.argmin(axis=1).astype(np.int32)
        for index in range(k):
            members = features[labels == index]
            if len(members) == 0:
                centers[index] = features[int(rng.integers(0, len(features)))]
            else:
                centers[index] = members.mean(axis=0)
    return labels, centers


def _crop(image: Image.Image, box: list[float] | None) -> Image.Image:
    if not box:
        return image
    x1, y1, x2, y2 = (int(value) for value in box)
    x1 = max(0, min(x1, image.width - 1))
    y1 = max(0, min(y1, image.height - 1))
    x2 = max(x1 + 1, min(x2, image.width))
    y2 = max(y1 + 1, min(y2, image.height))
    return image.crop((x1, y1, x2, y2))


def _crop_mask(mask: np.ndarray, box: list[float] | None, height: int, width: int) -> np.ndarray:
    if box:
        x1, y1, x2, y2 = (int(value) for value in box)
        mask = mask[y1:y2, x1:x2]
    if mask.shape[0] != height or mask.shape[1] != width:
        mask_image = Image.fromarray((mask > 0).astype(np.uint8) * 255)
        mask_image = mask_image.resize((width, height))
        mask = np.asarray(mask_image) > 0
    return mask


def _erode(solid: np.ndarray, radius: int) -> np.ndarray:
    """True where the whole (2 * radius + 1) square around a pixel is True.

    Same result as Pillow's MinFilter. That one gets much slower as the square
    grows: on a 12-megapixel phone photo it took over 90 seconds. Here the time
    does not depend on the radius.
    """
    result = solid
    for axis in (0, 1):
        length = result.shape[axis]
        holes = np.cumsum(~result, axis=axis, dtype=np.int32)
        holes = np.insert(holes, 0, 0, axis=axis)
        index = np.arange(length)
        high = np.minimum(index + radius + 1, length)
        low = np.maximum(index - radius, 0)
        result = np.take(holes, high, axis=axis) == np.take(holes, low, axis=axis)
    return result


def _inner_mask(mask: np.ndarray) -> np.ndarray:
    """Trim the garment's edge, where background color bleeds in."""
    solid = np.asarray(mask) > 0
    trimmed = _erode(solid, max(1, min(solid.shape) // 60))
    # Thin pieces (straps, belts) would vanish; keep the full mask for those.
    return trimmed if trimmed.sum() >= solid.sum() * 0.5 else solid


def _hex(rgb: np.ndarray) -> str:
    channels = [int(np.clip(round(float(channel)), 0, 255)) for channel in rgb]
    return "#{:02X}{:02X}{:02X}".format(*channels)
