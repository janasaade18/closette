"""One product photo in: can the app use it, and what is it?

Runs inside the warm ML service (POST /v1/garments/product-check). The decision
comes from quality/product_photo.py. Type, color and pattern come from the same
models as the closet, so Muse knows a shop piece as well as it knows an owned one.
"""

from __future__ import annotations

from PIL import Image

from quality.product_photo import CATEGORY_GROUPS, LYING_ALONE_CATEGORIES, check_photo, is_too_dark
from quality.save_prep import _color_pattern


class SegmenterMissing(Exception):
    """Without SegFormer nothing can be decided, so nothing may be approved."""


def check_product(type_pipeline, image: Image.Image, *, category: str | None, k: int = 6) -> dict:
    image = image.convert("RGB")
    segmenter = getattr(type_pipeline, "segmenter", None)
    if segmenter is None:
        raise SegmenterMissing("The segmentation model is not loaded.")
    localization = segmenter.segment(image)
    seen = {
        "size": image.size,
        "category": category,
        "too_dark": is_too_dark(image),
    }
    label_map = localization.label_map if localization is not None else None
    decision = check_photo(label_map, **seen)
    details = None
    alone = (category or "").strip().lower() in LYING_ALONE_CATEGORIES
    if decision.status != "rejected" and (localization is not None or alone):
        typed = type_pipeline.predict_image(image, include_mask=True, localization=localization)
        decision = check_photo(
            label_map,
            **seen,
            garment_group=typed.get("category"),
            garment_confidence=float(typed.get("confidence") or 0),
        )
        details = _details(image, typed, category, k)
    return {**decision.payload(), "details": details}


def _details(image: Image.Image, typed: dict, category: str | None, k: int) -> dict | None:
    """What Muse needs to match the piece. Missing details never block a photo."""
    if not typed.get("subcategory") or not typed.get("bbox"):
        return None
    cp = _color_pattern()
    try:
        garment = cp._describe(image, cp._item_from_type(typed), k)
    except Exception:  # noqa: BLE001
        garment = {}
    expected = CATEGORY_GROUPS.get((category or "").lower())
    agrees = expected is None or typed.get("category") in expected
    return {
        "group": typed.get("category"),
        "subcategory": typed.get("subcategory"),
        "confidence": typed.get("confidence"),
        # "review" means the type model wasn't sure. A type from another category
        # than the brand chose (a boot called a dress) would mislead Muse.
        "sure": typed.get("status") == "success" and agrees,
        "color": garment.get("color"),
        "pattern": garment.get("pattern"),
    }
