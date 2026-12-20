"""Pattern label from a garment crop.

Masks the garment crop when a SegFormer mask is provided so background walls,
floors, and rugs do not vote. Abstains when the crop is mostly background.

Primary scoring combines the fine-tuned MobileNetV3-Small head
(`weights/pattern_mobilenet.pt`) with temperature-calibrated FashionCLIP
zero-shot verification (`clip_fallback.py`), plus structural guards:
- uniform-fabric guard prevents smooth folded solids from firing as prints;
- multi-color-block guard prevents solid open jackets with a contrasting lining
  or zipper from firing as `color_block`.
Falls back to the Gabor linear head (`weights/pattern_head.npz`) when the
MobileNet file is missing. Every response records which path ran and whether
the crop was masked.
"""

from __future__ import annotations

import logging
from pathlib import Path

import numpy as np
from PIL import Image

from crop_utils import (
    box_crop,
    has_multiple_color_blocks,
    is_uniform_fabric,
    prepare_garment_crop,
)

logger = logging.getLogger("closette.garment.pattern")

PATTERN_LABELS = (
    "solid",
    "striped",
    "checked",
    "plaid",
    "polka_dot",
    "floral",
    "graphic_print",
    "abstract_print",
    "camouflage",
    "animal_print",
    "color_block",
    "other",
    "unknown",
)

MIN_CONFIDENCE = 0.55
MIN_MARGIN = 0.10
# High-trust gate required for MobileNet to override an uncertain FashionCLIP.
MOBILENET_SOLO_CONFIDENCE = 0.72
MOBILENET_SOLO_MARGIN = 0.20
# Classes where the 2-epoch frozen MobileNet head frequently false-positives on
# indoor wrinkles, hangers, and shadows; require very high confidence or CLIP agreement.
UNRELIABLE_CNN = frozenset(
    {"polka_dot", "animal_print", "camouflage", "abstract_print", "floral", "other"}
)
MIN_UNRELIABLE_CONFIDENCE = 0.90
PRINT_CLASSES = frozenset(
    {
        "striped",
        "checked",
        "plaid",
        "polka_dot",
        "floral",
        "camouflage",
        "animal_print",
        "abstract_print",
    }
)

FINE_TUNE = Path(__file__).with_name("weights") / "pattern_mobilenet.pt"
_GABOR_CACHE: dict[tuple[int, float, float], np.ndarray] = {}
_HEAD: dict | None = None
_CNN = None
_CNN_TRANSFORM = None
HEAD_CLASSES = (
    "solid",
    "striped",
    "checked",
    "plaid",
    "polka_dot",
    "color_block",
    "unknown",
)


def classify_pattern(
    image: Image.Image,
    *,
    box: list[float] | None = None,
    mask: np.ndarray | None = None,
) -> dict:
    prepared = prepare_garment_crop(image, box=box, mask=mask)
    crop_mode = "masked" if prepared.masked else "unmasked"

    if prepared.mostly_background:
        return _result(
            "unknown",
            0.0,
            path="background_guard",
            crop=crop_mode,
            foreground_ratio=prepared.foreground_ratio,
        )

    crop = prepared.image
    fine_tuned = _classify_finetuned_crop(crop)

    from clip_fallback import classify_pattern_clip

    clip = classify_pattern_clip(crop, fabric_patch=prepared.fabric_patch)

    if clip is not None:
        # 1. Both MobileNet and FashionCLIP agree on a non-unknown label.
        if (
            fine_tuned is not None
            and fine_tuned["primary"] != "unknown"
            and fine_tuned["primary"] == clip["primary"]
        ):
            chosen = _apply_structural_guards(
                crop,
                prepared.mask_crop,
                fine_tuned["primary"],
                fine_tuned["confidence"],
                second_label=clip.get("second_label"),
            )
            return _result(
                chosen[0],
                chosen[1],
                path="mobilenet",
                crop=crop_mode,
                foreground_ratio=prepared.foreground_ratio,
            )

        # 2. FashionCLIP is confident -> prefer it over noisy MobileNet guesses.
        if clip["primary"] != "unknown":
            chosen = _apply_structural_guards(
                crop,
                prepared.mask_crop,
                clip["primary"],
                clip["confidence"],
                second_label=clip.get("second_label"),
            )
            return _result(
                chosen[0],
                chosen[1],
                path="fashionclip",
                crop=crop_mode,
                foreground_ratio=prepared.foreground_ratio,
            )

        # 3. FashionCLIP abstained: allow MobileNet ONLY on high-trust reliable classes.
        if (
            fine_tuned is not None
            and fine_tuned["primary"] != "unknown"
            and fine_tuned["primary"] not in UNRELIABLE_CNN
            and fine_tuned["confidence"] >= MOBILENET_SOLO_CONFIDENCE
            and fine_tuned.get("margin", 0.0) >= MOBILENET_SOLO_MARGIN
        ):
            chosen = _apply_structural_guards(
                crop,
                prepared.mask_crop,
                fine_tuned["primary"],
                fine_tuned["confidence"],
            )
            return _result(
                chosen[0],
                chosen[1],
                path="mobilenet",
                crop=crop_mode,
                foreground_ratio=prepared.foreground_ratio,
            )

        return _result(
            "unknown",
            clip["confidence"],
            path="fashionclip",
            crop=crop_mode,
            foreground_ratio=prepared.foreground_ratio,
        )

    # FashionCLIP unavailable: MobileNet primary, Gabor fallback when .pt is missing.
    if fine_tuned is not None:
        chosen = _apply_structural_guards(
            crop, prepared.mask_crop, fine_tuned["primary"], fine_tuned["confidence"]
        )
        return _result(
            chosen[0],
            chosen[1],
            path="mobilenet",
            crop=crop_mode,
            foreground_ratio=prepared.foreground_ratio,
        )

    gabor = classify_gabor(crop)
    return _result(
        gabor["primary"],
        gabor["confidence"],
        path="gabor",
        crop=crop_mode,
        foreground_ratio=prepared.foreground_ratio,
    )


def _apply_structural_guards(
    crop: Image.Image,
    mask_crop: np.ndarray | None,
    label: str,
    confidence: float,
    *,
    second_label: str | None = None,
) -> tuple[str, float]:
    """Enforce physical visual invariants that prevent known false positives."""
    # Guard 1: Smooth single-tone fabric should not fire as a print.
    if label in PRINT_CLASSES and confidence < 0.78:
        if is_uniform_fabric(crop, mask_crop):
            if second_label == "solid" or confidence < 0.65:
                return "solid", confidence
            return "unknown", confidence

    # Guard 2: color_block requires genuinely distinct multi-panel color regions.
    if label == "color_block" and not has_multiple_color_blocks(crop, mask_crop):
        if second_label == "solid":
            return "solid", confidence
        return "unknown", confidence

    return label, confidence


def _result(
    primary: str,
    confidence: float,
    *,
    path: str,
    crop: str,
    foreground_ratio: float,
) -> dict:
    payload = {
        "primary": primary,
        "confidence": round(float(confidence), 4),
        "path": path,
        "crop": crop,
        "foreground_ratio": round(float(foreground_ratio), 3),
    }
    logger.info(
        "pattern primary=%s confidence=%.4f path=%s crop=%s fg=%.3f",
        payload["primary"],
        payload["confidence"],
        path,
        crop,
        payload["foreground_ratio"],
    )
    return payload


def classify_gabor(
    image: Image.Image,
    *,
    box: list[float] | None = None,
    mask: np.ndarray | None = None,
) -> dict:
    prepared = prepare_garment_crop(image, box=box, mask=mask)
    crop_mode = "masked" if prepared.masked else "unmasked"
    if prepared.mostly_background:
        return _result(
            "unknown",
            0.0,
            path="background_guard",
            crop=crop_mode,
            foreground_ratio=prepared.foreground_ratio,
        )
    features = texture_features(prepared.image)
    probabilities = _predict(features)
    index = int(probabilities.argmax())
    label = HEAD_CLASSES[index]
    confidence = float(probabilities[index])
    if label == "unknown" or confidence < MIN_CONFIDENCE:
        unknown_index = HEAD_CLASSES.index("unknown")
        return _result(
            "unknown",
            float(probabilities[unknown_index]),
            path="gabor",
            crop=crop_mode,
            foreground_ratio=prepared.foreground_ratio,
        )
    return _result(
        label,
        confidence,
        path="gabor",
        crop=crop_mode,
        foreground_ratio=prepared.foreground_ratio,
    )


def _classify_finetuned(image: Image.Image, box: list[float] | None) -> dict | None:
    return _classify_finetuned_crop(_crop(image, box))


def _classify_finetuned_crop(crop: Image.Image) -> dict | None:
    model, transform, labels = _load_finetuned()
    if model is None or transform is None or labels is None:
        return None
    import torch

    batch = transform(crop).unsqueeze(0)
    with torch.no_grad():
        probabilities = torch.softmax(model(batch), dim=1)[0].cpu().numpy()
    order = np.argsort(probabilities)[::-1]
    top = int(order[0])
    second = int(order[1]) if len(order) > 1 else top
    label = labels[top]
    confidence = float(probabilities[top])
    margin = float(probabilities[top] - probabilities[second]) if second != top else confidence
    floor = MIN_UNRELIABLE_CONFIDENCE if label in UNRELIABLE_CNN else MIN_CONFIDENCE
    if label == "unknown" or confidence < floor or margin < MIN_MARGIN:
        return {"primary": "unknown", "confidence": round(confidence, 4), "margin": round(margin, 4)}
    return {"primary": label, "confidence": round(confidence, 4), "margin": round(margin, 4)}


def _load_finetuned():
    global _CNN, _CNN_TRANSFORM
    if _CNN is not None:
        return _CNN
    if not FINE_TUNE.exists():
        return None, None, None
    import torch
    from torchvision import models

    blob = torch.load(FINE_TUNE, map_location="cpu", weights_only=False)
    labels = tuple(blob["labels"])
    weights = models.MobileNet_V3_Small_Weights.DEFAULT
    model = models.mobilenet_v3_small(weights=None)
    model.classifier[3] = torch.nn.Linear(model.classifier[3].in_features, len(labels))
    model.load_state_dict(blob["state_dict"])
    model.eval()
    _CNN = (model, weights.transforms(), labels)
    _CNN_TRANSFORM = weights.transforms()
    return _CNN


def texture_features(image: Image.Image, *, box: list[float] | None = None) -> np.ndarray:
    crop = _crop(image, box).resize((96, 96), Image.Resampling.NEAREST)
    rgb = np.asarray(crop, dtype=np.float32)
    gray = rgb.mean(axis=2) / 255.0
    energies = gabor_energies(gray)
    by_angle = {angle: float(np.mean(values)) for angle, values in energies.items()}
    orthogonal = min(by_angle[0.0], by_angle[90.0])
    diagonal = min(by_angle[45.0], by_angle[135.0])
    total = float(sum(by_angle.values())) + 1e-6
    dominance = max(by_angle.values()) / total
    return np.array(
        [
            np.log1p(by_angle[0.0]),
            np.log1p(by_angle[45.0]),
            np.log1p(by_angle[90.0]),
            np.log1p(by_angle[135.0]),
            np.log1p(diagonal) - np.log1p(orthogonal),
            _sign_changes(gray.mean(axis=0)) / 30.0,
            _sign_changes(gray.mean(axis=1)) / 30.0,
            _blob_count(gray) / 80.0,
            _sharp_jump(rgb) / 200.0,
            _region_split(rgb) / 200.0,
            dominance,
            np.log1p(total),
        ],
        dtype=np.float64,
    )


def _predict(features: np.ndarray) -> np.ndarray:
    head = _load_head()
    scale = np.where(head["std"] < 1e-6, 1.0, head["std"])
    logits = ((features - head["mean"]) / scale) @ head["weights"] + head["bias"]
    logits = logits - logits.max()
    exp = np.exp(logits)
    return exp / exp.sum()


def _load_head() -> dict:
    global _HEAD
    if _HEAD is not None:
        return _HEAD
    path = Path(__file__).with_name("weights") / "pattern_head.npz"
    if not path.exists():
        from fit_pattern import train

        train(path)
    loaded = np.load(path)
    _HEAD = {
        "weights": loaded["weights"],
        "bias": loaded["bias"],
        "mean": loaded["mean"],
        "std": loaded["std"],
    }
    return _HEAD


def gabor_energies(gray: np.ndarray) -> dict[float, list[float]]:
    angles = (0.0, 45.0, 90.0, 135.0)
    energies = {angle: [] for angle in angles}
    spectrum = np.fft.fft2(gray - gray.mean())
    for wavelength in (4.0, 8.0, 16.0):
        for angle in angles:
            kernel = _gabor_kernel(gray.shape, wavelength, angle)
            response = np.fft.ifft2(spectrum * kernel).real
            energies[angle].append(float(np.mean(response**2)))
    return energies


def cnn_features(image: Image.Image) -> np.ndarray | None:
    """MobileNetV3-Small penultimate vector. None when torch is not installed."""
    try:
        import torch
        from torchvision import models
    except ImportError:
        return None

    weights = models.MobileNet_V3_Small_Weights.DEFAULT
    model = models.mobilenet_v3_small(weights=weights)
    model.classifier = torch.nn.Identity()
    model.eval()
    batch = weights.transforms()(image.convert("RGB")).unsqueeze(0)
    with torch.no_grad():
        vector = model(batch).flatten().numpy()
    return vector


def _gabor_kernel(shape: tuple[int, int], wavelength: float, angle_deg: float) -> np.ndarray:
    key = (shape, wavelength, angle_deg)
    cached = _GABOR_CACHE.get(key)
    if cached is not None:
        return cached
    sigma = 0.56 * wavelength
    theta = np.deg2rad(angle_deg)
    half_y = shape[0] // 2
    half_x = shape[1] // 2
    y, x = np.mgrid[-half_y : shape[0] - half_y, -half_x : shape[1] - half_x]
    x_theta = x * np.cos(theta) + y * np.sin(theta)
    y_theta = -x * np.sin(theta) + y * np.cos(theta)
    gaussian = np.exp(-(x_theta**2 + (0.5 * y_theta) ** 2) / (2 * sigma**2))
    wave = np.cos(2 * np.pi * x_theta / wavelength)
    kernel = gaussian * wave
    kernel = kernel - kernel.mean()
    frequency = np.fft.fft2(np.fft.ifftshift(kernel))
    _GABOR_CACHE[key] = frequency
    return frequency


def _crop(image: Image.Image, box: list[float] | None) -> Image.Image:
    return box_crop(image, box)


def _region_split(rgb: np.ndarray) -> float:
    left = rgb[:, : rgb.shape[1] // 2].mean()
    right = rgb[:, rgb.shape[1] // 2 :].mean()
    return float(abs(left - right))


def _sharp_jump(rgb: np.ndarray) -> float:
    columns = rgb.mean(axis=0)
    rows = rgb.mean(axis=1)
    jump_x = float(np.abs(np.diff(columns, axis=0)).mean(axis=1).max())
    jump_y = float(np.abs(np.diff(rows, axis=0)).mean(axis=1).max())
    return max(jump_x, jump_y)


def _sign_changes(signal: np.ndarray) -> int:
    centered = signal - signal.mean()
    if float(np.std(centered)) < 0.03:
        return 0
    signs = np.sign(centered)
    return int(np.sum(signs[1:] * signs[:-1] < 0))


def _blob_count(gray: np.ndarray) -> int:
    dark = gray < np.quantile(gray, 0.35)
    return _count_components(dark)


def _count_components(mask: np.ndarray) -> int:
    seen = np.zeros(mask.shape, dtype=bool)
    count = 0
    height, width = mask.shape
    for y in range(height):
        for x in range(width):
            if not mask[y, x] or seen[y, x]:
                continue
            stack = [(y, x)]
            seen[y, x] = True
            area = 0
            while stack:
                cy, cx = stack.pop()
                area += 1
                for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                    if 0 <= ny < height and 0 <= nx < width and mask[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((ny, nx))
            if 6 <= area <= 250:
                count += 1
    return count
