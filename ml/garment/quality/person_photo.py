"""Full-body person photo check for See it on me (runs on CPU).

Detects the person with torchvision's Faster R-CNN MobileNetV3-Large FPN (COCO
"person", BSD license) and reuses SegFormer clothes segmentation + lighting.py
for cut-off and darkness checks.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Sequence

import numpy as np
from PIL import Image

from paths import WEIGHTS
from quality.lighting import score_lighting

# All tunable thresholds in one place.
PERSON_CHECK_CONFIG: dict[str, float | int] = {
    "min_confidence": 0.5,
    "min_secondary_height_ratio": 0.15,
    "min_person_height_ratio": 0.60,
    "edge_margin_ratio": 0.02,
    "head_band_ratio": 0.25,
    "feet_band_ratio": 0.25,
    "min_body_part_pixels": 20,
    "min_blur_variance": 60.0,
    # Matches tryon/imaging.py TARGET_SIZE = (768, 1024) -> 3:4 center crop.
    "crop_aspect_ratio": 3.0 / 4.0,
}

# COCO class index for "person" in torchvision detection models.
COCO_PERSON_LABEL = 1

# SegFormer-B2 clothes label IDs (see inference/localize.py EXPECTED_LABELS).
HEAD_LABEL_IDS = (2, 11)  # Hair, Face
FEET_LABEL_IDS = (9, 10, 12, 13)  # Left-shoe, Right-shoe, Left-leg, Right-leg

TIPS: dict[str, str] = {
    "no_person": "We couldn't find a person. Take a full-body photo of yourself.",
    "multiple_people": "Only one person, please. Try again with just you in the photo.",
    "too_small": "You're too far away. Step a little closer.",
    "cut_off_head": "Your head is cut off. Step back and try again.",
    "cut_off_feet": "Your feet are cut off. Step back and try again.",
    "too_dark": "It's too dark. Find more light and try again.",
    "blurry": "The photo is blurry. Hold still and try again.",
}

TORCHVISION_WEIGHTS_DIR = WEIGHTS / "torchvision"


@dataclass(frozen=True)
class PersonDetection:
    """Normalized [x, y, w, h] person box in [0, 1] and detector confidence."""

    box: tuple[float, float, float, float]
    score: float

    @property
    def height_ratio(self) -> float:
        return self.box[3]


def compute_crop_box(
    width: int,
    height: int,
    *,
    aspect_ratio: float = float(PERSON_CHECK_CONFIG["crop_aspect_ratio"]),
) -> list[float]:
    """Normalized [x, y, w, h] center 3:4 crop kept by tryon/imaging.py.

    tryon/imaging.py calls ImageOps.fit(image, (768, 1024), centering=(0.5, 0.5)),
    which crops the overflowing axis equally from both sides.
    Mirrored in TypeScript by computeTryOnCropBox in src/tryon/look-image.ts.
    """
    if width <= 0 or height <= 0:
        return [0.0, 0.0, 1.0, 1.0]
    image_aspect = width / height
    if abs(image_aspect - aspect_ratio) < 1e-6:
        return [0.0, 0.0, 1.0, 1.0]
    if image_aspect > aspect_ratio:
        crop_w = aspect_ratio / image_aspect
        return [round((1.0 - crop_w) / 2.0, 4), 0.0, round(crop_w, 4), 1.0]
    crop_h = image_aspect / aspect_ratio
    return [0.0, round((1.0 - crop_h) / 2.0, 4), 1.0, round(crop_h, 4)]


def laplacian_variance(image: Image.Image) -> float:
    """Variance of the 4-neighbor discrete Laplacian on grayscale pixels."""
    gray = np.asarray(image.convert("L"), dtype=np.float32)
    if gray.shape[0] < 3 or gray.shape[1] < 3:
        return 0.0
    lap = (
        gray[:-2, 1:-1]
        + gray[2:, 1:-1]
        + gray[1:-1, :-2]
        + gray[1:-1, 2:]
        - 4.0 * gray[1:-1, 1:-1]
    )
    return float(lap.var())


class PersonDetector:
    """Lazy-loaded CPU person detector using torchvision Faster R-CNN MobileNetV3-Large FPN."""

    def __init__(self) -> None:
        self._model = None
        self._preprocess = None
        self._torch = None

    def load(self) -> None:
        if self._model is not None:
            return
        import torch
        from torchvision.models.detection import (
            FasterRCNN_MobileNet_V3_Large_FPN_Weights,
            fasterrcnn_mobilenet_v3_large_fpn,
        )

        TORCHVISION_WEIGHTS_DIR.mkdir(parents=True, exist_ok=True)
        torch.hub.set_dir(str(TORCHVISION_WEIGHTS_DIR))
        weights = FasterRCNN_MobileNet_V3_Large_FPN_Weights.DEFAULT
        model = fasterrcnn_mobilenet_v3_large_fpn(weights=weights)
        model.eval()
        self._model = model
        self._preprocess = weights.transforms()
        self._torch = torch

    def detect(self, image: Image.Image) -> list[PersonDetection]:
        self.load()
        assert self._model is not None
        assert self._preprocess is not None
        assert self._torch is not None

        rgb = image.convert("RGB")
        width, height = rgb.size
        if width <= 0 or height <= 0:
            return []

        tensor = self._preprocess(rgb)
        with self._torch.no_grad():
            outputs = self._model([tensor])[0]

        boxes = outputs["boxes"].cpu().numpy()
        labels = outputs["labels"].cpu().numpy()
        scores = outputs["scores"].cpu().numpy()

        detections: list[PersonDetection] = []
        for raw_box, label, score in zip(boxes, labels, scores):
            if int(label) != COCO_PERSON_LABEL:
                continue
            x1, y1, x2, y2 = (float(v) for v in raw_box)
            nx = max(0.0, min(1.0, x1 / width))
            ny = max(0.0, min(1.0, y1 / height))
            nx2 = max(nx, min(1.0, x2 / width))
            ny2 = max(ny, min(1.0, y2 / height))
            detections.append(
                PersonDetection(
                    box=(nx, ny, nx2 - nx, ny2 - ny),
                    score=float(score),
                )
            )
        return detections


_SHARED_DETECTOR: PersonDetector | None = None


def shared_person_detector() -> PersonDetector:
    global _SHARED_DETECTOR
    if _SHARED_DETECTOR is None:
        _SHARED_DETECTOR = PersonDetector()
    return _SHARED_DETECTOR


def _round_box(box: tuple[float, float, float, float]) -> list[float]:
    return [round(float(v), 4) for v in box]


def _crop_person(image: Image.Image, box: tuple[float, float, float, float]) -> Image.Image:
    width, height = image.size
    x, y, w, h = box
    left = max(0, min(width - 1, int(round(x * width))))
    top = max(0, min(height - 1, int(round(y * height))))
    right = max(left + 1, min(width, int(round((x + w) * width))))
    bottom = max(top + 1, min(height, int(round((y + h) * height))))
    return image.crop((left, top, right, bottom))


def _check_cut_off(
    box: tuple[float, float, float, float],
    label_map: np.ndarray | None,
    cfg: dict[str, float | int],
) -> str | None:
    """Return 'head', 'feet', or None."""
    x, y, w, h = box
    edge_margin = float(cfg["edge_margin_ratio"])
    head_edge = y <= edge_margin
    feet_edge = (y + h) >= (1.0 - edge_margin)

    missing_head_label = False
    missing_feet_label = False
    if label_map is not None and label_map.ndim == 2 and label_map.size > 0:
        map_h, map_w = label_map.shape
        x1 = max(0, min(map_w - 1, int(round(x * map_w))))
        x2 = max(x1 + 1, min(map_w, int(round((x + w) * map_w))))
        y1 = max(0, min(map_h - 1, int(round(y * map_h))))
        y2 = max(y1 + 1, min(map_h, int(round((y + h) * map_h))))
        box_h = max(1, y2 - y1)

        head_end = min(y2, y1 + max(1, int(round(box_h * float(cfg["head_band_ratio"])))))
        feet_start = max(y1, y2 - max(1, int(round(box_h * float(cfg["feet_band_ratio"])))))

        min_px = int(cfg["min_body_part_pixels"])
        head_band = label_map[y1:head_end, x1:x2]
        feet_band = label_map[feet_start:y2, x1:x2]
        missing_head_label = int(np.isin(head_band, HEAD_LABEL_IDS).sum()) < min_px
        missing_feet_label = int(np.isin(feet_band, FEET_LABEL_IDS).sum()) < min_px

    if head_edge or missing_head_label:
        return "head"
    if feet_edge or missing_feet_label:
        return "feet"
    return None


def _is_too_dark(image: Image.Image) -> bool:
    lighting = score_lighting(image)
    if lighting.get("severity") != "fail":
        return False
    issues = set(lighting.get("issues") or [])
    mean_luma = float((lighting.get("metrics") or {}).get("mean_luma", 255.0))
    return bool(issues & {"too_dark", "shadow_clip"}) or mean_luma < 45.0


def _response(
    *,
    ok: bool,
    blocking: bool,
    issue: str | None,
    tip: str,
    person_box: list[float] | None,
    crop_box: list[float],
) -> dict:
    return {
        "ok": ok,
        "blocking": blocking,
        "issue": issue,
        "tip": tip,
        "person_box": person_box,
        "crop_box": crop_box,
    }


def check_person_photo(
    image: Image.Image,
    *,
    detector: PersonDetector | Callable[[Image.Image], Sequence[PersonDetection]] | None = None,
    segmenter=None,
    label_map: np.ndarray | None = None,
    config: dict[str, float | int] | None = None,
) -> dict:
    """Validate a full-body photo for See it on me.

    Checks run in strict order:
      1. no_person (block)
      2. multiple_people (block)
      3. too_small (warn)
      4. cut_off (warn)
      5. too_dark (warn)
      6. blurry (warn)
    """
    cfg = {**PERSON_CHECK_CONFIG, **(config or {})}
    rgb = image.convert("RGB")
    crop_box = compute_crop_box(rgb.width, rgb.height, aspect_ratio=float(cfg["crop_aspect_ratio"]))

    if detector is None:
        raw_detections = shared_person_detector().detect(rgb)
    elif callable(detector):
        raw_detections = list(detector(rgb))
    else:
        raw_detections = detector.detect(rgb)

    min_conf = float(cfg["min_confidence"])
    persons = [d for d in raw_detections if d.score >= min_conf]

    # 1. no_person (BLOCK)
    if not persons:
        return _response(
            ok=False,
            blocking=True,
            issue="no_person",
            tip=TIPS["no_person"],
            person_box=None,
            crop_box=crop_box,
        )

    # 2. multiple_people (BLOCK)
    min_secondary_h = float(cfg["min_secondary_height_ratio"])
    significant = [d for d in persons if d.height_ratio >= min_secondary_h]
    primary = max(significant or persons, key=lambda d: (d.height_ratio, d.score))
    primary_box = _round_box(primary.box)

    if len(significant) >= 2:
        return _response(
            ok=False,
            blocking=True,
            issue="multiple_people",
            tip=TIPS["multiple_people"],
            person_box=primary_box,
            crop_box=crop_box,
        )

    # 3. too_small (WARN)
    if primary.height_ratio < float(cfg["min_person_height_ratio"]):
        return _response(
            ok=False,
            blocking=False,
            issue="too_small",
            tip=TIPS["too_small"],
            person_box=primary_box,
            crop_box=crop_box,
        )

    # 4. cut_off (WARN)
    seg_map = label_map
    if seg_map is None and segmenter is not None:
        localization = segmenter.segment(rgb)
        if localization is not None:
            seg_map = localization.label_map

    cut_part = _check_cut_off(primary.box, seg_map, cfg)
    if cut_part is not None:
        tip = TIPS["cut_off_head"] if cut_part == "head" else TIPS["cut_off_feet"]
        return _response(
            ok=False,
            blocking=False,
            issue="cut_off",
            tip=tip,
            person_box=primary_box,
            crop_box=crop_box,
        )

    # 5. too_dark (WARN)
    if _is_too_dark(rgb):
        return _response(
            ok=False,
            blocking=False,
            issue="too_dark",
            tip=TIPS["too_dark"],
            person_box=primary_box,
            crop_box=crop_box,
        )

    # 6. blurry (WARN)
    person_crop = _crop_person(rgb, primary.box)
    if laplacian_variance(person_crop) < float(cfg["min_blur_variance"]):
        return _response(
            ok=False,
            blocking=False,
            issue="blurry",
            tip=TIPS["blurry"],
            person_box=primary_box,
            crop_box=crop_box,
        )

    return _response(
        ok=True,
        blocking=False,
        issue=None,
        tip="",
        person_box=primary_box,
        crop_box=crop_box,
    )
