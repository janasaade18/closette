"""Garment localization from a semantic label map.

The runtime model is SegFormer-B2 fine-tuned on clothes
(mattmdjaga/segformer_b2_clothes). This module does not invent a box when
that model is absent or finds no garment.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from PIL import Image

from inference.device import LOADING, place, running_on
from paths import SEGFORMER_DIR, require_local_model

# Checked against the checkpoint id2label before use.
EXPECTED_LABELS = {
    0: "Background",
    1: "Hat",
    2: "Hair",
    3: "Sunglasses",
    4: "Upper-clothes",
    5: "Skirt",
    6: "Pants",
    7: "Dress",
    8: "Belt",
    9: "Left-shoe",
    10: "Right-shoe",
    11: "Face",
    12: "Left-leg",
    13: "Right-leg",
    14: "Left-arm",
    15: "Right-arm",
    16: "Bag",
    17: "Scarf",
}

GARMENT_LABELS = {
    "Hat",
    "Upper-clothes",
    "Skirt",
    "Pants",
    "Dress",
    "Belt",
    "Left-shoe",
    "Right-shoe",
    "Bag",
    "Scarf",
}

SHOE_LABELS = {"Left-shoe", "Right-shoe"}

# SegFormer often paints sleeves/folds as arms or legs. Keep those labels so
# fabric sleeves survive, then quality.cutout drops bare-skin pixels.
CUTOUT_LABELS = {
    "Hat": {"Hat"},
    "Upper-clothes": {"Upper-clothes", "Left-arm", "Right-arm"},
    "Skirt": {"Skirt", "Left-leg", "Right-leg"},
    "Pants": {"Pants", "Left-leg", "Right-leg"},
    "Dress": {"Dress", "Left-arm", "Right-arm", "Left-leg", "Right-leg"},
    "Belt": {"Belt"},
    "Left-shoe": SHOE_LABELS,
    "Right-shoe": SHOE_LABELS,
    "Bag": {"Bag"},
    "Scarf": {"Scarf"},
}

# Coarse mask labels that may agree with a Closette category.
# A skirt region is a bottom. Dress has its own mask class, so a skirt
# outline must not count as agreement with a dress prediction.
COARSE_GROUPS = {
    "Hat": {"accessories"},
    "Upper-clothes": {"tops", "outerwear"},
    "Skirt": {"bottoms"},
    "Pants": {"bottoms", "one-piece"},
    "Dress": {"one-piece"},
    "Belt": {"accessories"},
    "Left-shoe": {"footwear"},
    "Right-shoe": {"footwear"},
    "Bag": {"accessories"},
    "Scarf": {"accessories"},
}

SEGFORMER_ID = "mattmdjaga/segformer_b2_clothes"
CROP_PADDING = 0.08


@dataclass
class Localization:
    bbox: tuple[int, int, int, int]
    mask: np.ndarray
    # None when the item was found by its background, not by SegFormer.
    coarse_label: str | None
    groups: set[str] | None
    # Full-resolution SegFormer labels, used by the cutout to spot a person.
    label_map: np.ndarray | None = None
    # How sure SegFormer is that each spot is not background (0..1, coarse grid).
    foreground: np.ndarray | None = None

    def core_mask(self) -> np.ndarray | None:
        """The garment class alone, without the arm/leg labels kept for sleeves."""
        if self.label_map is None:
            return None
        return np.isin(self.label_map, _ids_for(self.coarse_label))


# On clothes SegFormer draws a solid shape: over 128 test photos the unsure area
# is 0.02 to 0.86 times the shape. On a screen, a cat or a cup it draws a faint
# smear and the unsure area is larger than the shape.
FAINT = 1.0


def is_faint(foreground: np.ndarray | None) -> bool:
    """True when SegFormer sees only a smear, so probably no garment."""
    if foreground is None:
        return False
    solid = int((foreground >= 0.5).sum())
    unsure = int(((foreground > 0.2) & (foreground < 0.8)).sum())
    return solid == 0 or unsure > FAINT * solid


def lone_item_mask(label_map: np.ndarray, *, footwear: bool = False) -> np.ndarray:
    """Everything SegFormer sees that isn't background, for an item nobody wears.

    SegFormer learned from people, so it names a lone shoe badly: red sandals
    came back as "top" and "bag" with a speck of "shoe". Its outline is right,
    only the names are wrong. When some other object is in the photo and one
    object really is labelled as a shoe, only the labelled one counts.
    """
    from quality.compose import _small_grid, label_components, resize_mask

    item = label_map > 0
    if not footwear or not item.any():
        return item
    size = label_map.shape[::-1]
    grid = _small_grid(label_map.shape)
    small = resize_mask(item, grid)
    shoes = resize_mask(np.isin(label_map, _ids_for("Left-shoe")), grid)
    labels, count = label_components(small)
    areas = np.bincount(labels.ravel(), minlength=count + 1)
    shoe_areas = np.bincount(labels[shoes].ravel(), minlength=count + 1)
    mostly_shoe = (shoe_areas >= 0.5 * np.maximum(areas, 1)) & (areas >= 0.002 * small.size)
    mostly_shoe[0] = False
    if not mostly_shoe.any():
        return item
    return item & resize_mask(mostly_shoe[labels], size)


def localization_from_label_map(
    label_map: np.ndarray,
    *,
    min_area_ratio: float,
) -> Localization | None:
    """Largest garment class in a full-resolution label map. None if it is too small."""
    if label_map.ndim != 2:
        raise ValueError("label map must be height by width")
    height, width = label_map.shape
    total = height * width
    if total == 0:
        return None

    best_name = None
    best_count = 0
    for name in GARMENT_LABELS:
        count = int(np.isin(label_map, _ids_for(name)).sum())
        if count > best_count:
            best_name = name
            best_count = count
    if best_name is None or best_count / total < min_area_ratio:
        return None

    # Primary class alone leaves sleeve/leg holes on many product photos.
    mask = mask_for_cutout(label_map, best_name)
    ys, xs = np.nonzero(mask)
    if ys.size == 0:
        return None
    bbox = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)
    return Localization(
        bbox=bbox,
        mask=mask,
        coarse_label=best_name,
        groups=set(COARSE_GROUPS[best_name]),
        label_map=label_map,
    )


def mask_for_cutout(label_map: np.ndarray, primary_label: str) -> np.ndarray:
    """Binary mask that keeps the garment plus closely related body parts."""
    names = CUTOUT_LABELS.get(primary_label, {primary_label})
    ids = [
        index
        for index, label in EXPECTED_LABELS.items()
        if label in names
    ]
    return np.isin(label_map, ids)


def _ids_for(name: str) -> list[int]:
    names = SHOE_LABELS if name in SHOE_LABELS else {name}
    return [index for index, label in EXPECTED_LABELS.items() if label in names]


def padded_box(
    bbox: tuple[int, int, int, int],
    width: int,
    height: int,
    padding: float = CROP_PADDING,
) -> tuple[int, int, int, int]:
    x1, y1, x2, y2 = bbox
    pad_x = (x2 - x1) * padding
    pad_y = (y2 - y1) * padding
    return (
        int(max(0, x1 - pad_x)),
        int(max(0, y1 - pad_y)),
        int(min(width, x2 + pad_x)),
        int(min(height, y2 + pad_y)),
    )


def encode_rle(mask: np.ndarray, *, max_side: int = 768) -> dict:
    """Downscale a binary mask and run-length encode it. Counts start with background."""
    image = Image.fromarray(mask.astype(np.uint8) * 255)
    height, width = mask.shape
    scale = min(1.0, max_side / max(height, width))
    if scale < 1:
        resized = (
            int(round(width * scale)),
            int(round(height * scale)),
        )
        # Bilinear keeps thin sleeves better than nearest when downscaling.
        image = image.resize(resized, Image.Resampling.BILINEAR)
        image = image.point(lambda value: 255 if value >= 128 else 0)
    values = np.asarray(image) > 0
    flat = values.astype(np.uint8).ravel()
    counts: list[int] = []
    if flat.size == 0:
        return _mask_payload(values, height, width, [])
    current = 0
    run = 0
    if int(flat[0]) == 1:
        counts.append(0)
        current = 1
    for value in flat.tolist():
        if value == current:
            run += 1
        else:
            counts.append(run)
            current = int(value)
            run = 1
    counts.append(run)
    return _mask_payload(values, height, width, counts)


def _mask_payload(values: np.ndarray, source_height: int, source_width: int, counts: list[int]) -> dict:
    height, width = values.shape
    return {
        "encoding": "rle-row-major",
        "start_value": 0,
        "width": int(width),
        "height": int(height),
        "source_width": int(source_width),
        "source_height": int(source_height),
        "counts": counts,
    }


class SegFormerSegmenter:
    """Lazy SegFormer. The first call downloads weights into the Hugging Face cache."""

    def __init__(self, model_id: str = SEGFORMER_ID) -> None:
        self.model_id = model_id
        self.name = "segformer-b2-clothes"
        self._model = None
        self._processor = None
        self._device = None

    def segment(self, image: Image.Image) -> Localization | None:
        self._ensure()
        import torch

        working, _scale = _limit_side(image, 1024)
        inputs = self._processor(images=working, return_tensors="pt")
        with running_on(self._device), torch.no_grad():
            logits = self._model(**{key: value.to(self._device) for key, value in inputs.items()}).logits.cpu()
        upsampled = torch.nn.functional.interpolate(
            logits,
            size=working.size[::-1],
            mode="bilinear",
            align_corners=False,
        )
        label_map = upsampled.argmax(dim=1)[0].numpy()
        if working.size != image.size:
            label_image = Image.fromarray(label_map.astype(np.uint8), mode="L")
            label_image = label_image.resize(image.size, Image.Resampling.NEAREST)
            label_map = np.asarray(label_image)
        from taxonomy import load_taxonomy

        minimum = float(load_taxonomy()["policy"]["min_garment_area_ratio"])
        localization = localization_from_label_map(label_map, min_area_ratio=minimum)
        if localization is not None:
            localization.foreground = 1.0 - logits.float().softmax(dim=1)[0, 0].numpy()
        return localization

    def _ensure(self) -> None:
        if self._model is not None:
            return
        with LOADING:
            if self._model is None:
                self._load()

    def _load(self) -> None:
        import torch
        from transformers import AutoModelForSemanticSegmentation, SegformerImageProcessor

        folder = require_local_model(SEGFORMER_DIR, "SegFormer")
        self._processor = SegformerImageProcessor.from_pretrained(folder, local_files_only=True)
        model = AutoModelForSemanticSegmentation.from_pretrained(folder, local_files_only=True).eval()
        labels = {int(key): value for key, value in model.config.id2label.items()}
        for index, name in EXPECTED_LABELS.items():
            if labels.get(index) != name:
                raise RuntimeError(
                    f"SegFormer label {index} is {labels.get(index)!r}, expected {name}"
                )
        picture = _trial_picture()

        def run(candidate, device, _dtype):
            inputs = self._processor(images=picture, return_tensors="pt")
            with torch.no_grad():
                output = candidate(**{key: value.to(device) for key, value in inputs.items()})
            return output.logits.float().cpu().numpy()

        self._model, self._device, _ = place(self.name, model, run)


def _trial_picture() -> Image.Image:
    picture = Image.new("RGB", (512, 512), (205, 200, 195))
    picture.paste((40, 60, 120), (130, 100, 380, 440))
    return picture


def _limit_side(image: Image.Image, max_side: int) -> tuple[Image.Image, float]:
    width, height = image.size
    scale = min(1.0, max_side / max(width, height))
    if scale >= 1:
        return image, 1.0
    resized = image.resize((int(width * scale), int(height * scale)), Image.Resampling.BILINEAR)
    return resized, scale
