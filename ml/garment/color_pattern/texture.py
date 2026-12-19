"""Fabric texture from a garment crop.

Masks the garment crop when a SegFormer mask is provided so background does not
vote, extracts a silhouette-free interior fabric patch, and abstains when the
crop is mostly background.

Reliability-based model routing:
- When FashionCLIP is available, texture is scored via fabric-property prompts
  blended across the masked garment crop and its interior fabric patch.
- `texture_mobilenet.pt` is accepted ONLY when it agrees with FashionCLIP's
  prediction (double confirmation). It is NOT allowed to override an uncertain
  FashionCLIP abstention because real-world evaluation showed MobileNet was
  only 42.9% accurate when FashionCLIP abstained (predominantly false `silk`).
- Standalone `texture_mobilenet.pt` runs only when FashionCLIP weights are
  unavailable on disk.

Every response records which path ran and whether the crop was masked.
Note: `wool` is intentionally not part of `TEXTURE_LABELS` yet (documented as
a taxonomy limitation).
"""

from __future__ import annotations

import logging
from pathlib import Path

import numpy as np
from PIL import Image

from crop_utils import box_crop, prepare_garment_crop

logger = logging.getLogger("closette.garment.texture")

TEXTURE_LABELS = (
    "denim",
    "cotton",
    "leather",
    "fur",
    "knit",
    "chiffon",
    "silk",
    "other",
    "unknown",
)

MIN_CONFIDENCE = 0.55
MIN_MARGIN = 0.12
WEIGHTS = Path(__file__).with_name("weights") / "texture_mobilenet.pt"
_MODEL = None
_TRANSFORM = None


def classify_texture(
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
    mobilenet = _classify_mobilenet(crop)

    from clip_fallback import classify_texture_clip

    clip = classify_texture_clip(crop, fabric_patch=prepared.fabric_patch)

    if clip is not None:
        # 1. Double-confirmed: MobileNet cleared its gate AND agrees with FashionCLIP.
        if (
            mobilenet is not None
            and mobilenet["primary"] != "unknown"
            and mobilenet["primary"] == clip["primary"]
        ):
            return _result(
                mobilenet["primary"],
                mobilenet["confidence"],
                path="mobilenet",
                crop=crop_mode,
                foreground_ratio=prepared.foreground_ratio,
            )

        # 2. FashionCLIP is confident -> trust it (multi-view interior fabric patch).
        if clip["primary"] != "unknown":
            return _result(
                clip["primary"],
                clip["confidence"],
                path="fashionclip",
                crop=crop_mode,
                foreground_ratio=prepared.foreground_ratio,
            )

        # 3. FashionCLIP abstained: do NOT let unreliable texture_mobilenet.pt
        # override an uncertain fabric crop. Return honest `unknown`.
        return _result(
            "unknown",
            clip["confidence"],
            path="fashionclip",
            crop=crop_mode,
            foreground_ratio=prepared.foreground_ratio,
        )

    # FashionCLIP unavailable on disk -> fall back to MobileNet head.
    if mobilenet is not None:
        return _result(
            mobilenet["primary"],
            mobilenet["confidence"],
            path="mobilenet",
            crop=crop_mode,
            foreground_ratio=prepared.foreground_ratio,
        )

    return _result(
        "unknown",
        0.0,
        path="none",
        crop=crop_mode,
        foreground_ratio=prepared.foreground_ratio,
    )


def _classify_mobilenet(crop: Image.Image) -> dict | None:
    model, transform = _load()
    if model is None or transform is None:
        return None
    import torch

    batch = transform(crop).unsqueeze(0)
    with torch.no_grad():
        probabilities = torch.softmax(model(batch), dim=1)[0].cpu().numpy()
    order = np.argsort(probabilities)[::-1]
    top = int(order[0])
    second = int(order[1]) if len(order) > 1 else top
    label = TEXTURE_LABELS[top]
    confidence = float(probabilities[top])
    margin = float(probabilities[top] - probabilities[second]) if second != top else confidence
    if label == "unknown" or confidence < MIN_CONFIDENCE or margin < MIN_MARGIN:
        return {"primary": "unknown", "confidence": round(confidence, 4)}
    return {"primary": label, "confidence": round(confidence, 4)}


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
        "texture primary=%s confidence=%.4f path=%s crop=%s fg=%.3f",
        payload["primary"],
        payload["confidence"],
        path,
        crop,
        payload["foreground_ratio"],
    )
    return payload


def _load():
    global _MODEL, _TRANSFORM
    if _MODEL is not None:
        return _MODEL, _TRANSFORM
    if not WEIGHTS.exists():
        return None, None
    import torch
    from torchvision import models

    blob = torch.load(WEIGHTS, map_location="cpu", weights_only=False)
    labels = tuple(blob["labels"])
    if labels != TEXTURE_LABELS[:-1]:
        raise ValueError("texture weight labels do not match TEXTURE_LABELS")
    weights = models.MobileNet_V3_Small_Weights.DEFAULT
    model = models.mobilenet_v3_small(weights=None)
    model.classifier[3] = torch.nn.Linear(model.classifier[3].in_features, len(labels))
    model.load_state_dict(blob["state_dict"])
    model.eval()
    _MODEL = model
    _TRANSFORM = weights.transforms()
    return _MODEL, _TRANSFORM


def _crop(image: Image.Image, box: list[float] | None) -> Image.Image:
    return box_crop(image, box)
