"""Decides if a brand's product photo can be used in the app.

Muse outfits and See it on me need a photo of ONE product. A photo of a whole
outfit doesn't say which piece is for sale, and the other clothes end up in the
try-on. So every product photo gets one answer:

    approved   used everywhere
    rejected   with a reason the brand can fix
    review     the photo is unclear, so a Closette admin decides

It reads the SegFormer label map. SegFormer learned from photos of people, so
its body labels are trustworthy, but it often paints two clothing labels on one
garment lying flat (jeans as "Pants" and "Upper-clothes"). That is why two
clothing labels only count as an outfit when a person is wearing them.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from PIL import Image

from quality.compose import dilate, erode, label_components

MODEL_VERSION = "product-photo-v1"

HAIR, UPPER, SKIRT, PANTS, DRESS, FACE = 2, 4, 5, 6, 7, 11
SHOES = (9, 10)
LIMBS = (12, 13, 14, 15)
LOWER = (SKIRT, PANTS)
CLOTHES = (UPPER, SKIRT, PANTS, DRESS)

# The shop categories that Muse can put in an outfit and See it on me can dress.
CLOTHING_CATEGORIES = {"tops", "bottoms", "dresses", "outerwear"}
# SegFormer often finds nothing in these photos, but the type model can still name them.
LYING_ALONE_CATEGORIES = {"shoes", "bags", "accessories", "jewelry"}
# Garment groups from taxonomy.json that agree with each shop category.
CATEGORY_GROUPS = {
    "tops": {"tops"},
    "bottoms": {"bottoms"},
    "dresses": {"one-piece"},
    "outerwear": {"outerwear"},
    "shoes": {"footwear"},
    "bags": {"accessories"},
    "accessories": {"accessories"},
    "jewelry": {"accessories"},  # products saved before jewelry joined accessories
}

MIN_SIDE = 500  # px, shorter side
MIN_GARMENT = 0.05  # of the photo
MIN_PERSON = 0.02  # of the photo
SECOND_GARMENT = 0.15  # of the larger garment, on a person
# The same with nobody in the photo, where one garment can get two labels.
UNCLEAR_SECOND = 0.20
CLEAR_SECOND_APART = 0.50  # two items that don't touch
CLEAR_SECOND = 0.75  # one on top of the other
MIN_SHOES = 0.01  # shoes under clothes: worn, even with the head out of frame
SEPARATE_ITEM = 0.35  # of the largest item
CUT_OFF_EDGE = 0.25  # of one side of the photo
DARK_LUMA = 60.0  # even the brightest parts are darker than this
SURE_TYPE = 0.6  # type model confidence

REASONS = {
    "full_outfit": "This shows a full outfit. Use a photo of this product alone.",
    "several_items": "There is more than one item. Use a photo of this product alone.",
    "no_garment": "We couldn't find a garment. Use a clear photo with a plain background.",
    "too_far": "The product is too small in the photo. Move closer or crop it.",
    "too_small": f"The photo is too small. Use one at least {MIN_SIDE} pixels wide and tall.",
    "too_dark": "The photo is too dark to see the product.",
    "maybe_outfit": "This might show more than one garment.",
    "category_mismatch": "The photo may not match the category you chose.",
}
TIPS = {
    "worn": "A photo without a model gives a cleaner try-on.",
    "cut_off": "Part of the product is outside the photo.",
}


def is_too_dark(image: Image.Image) -> bool:
    """Only darkness is checked. The closet's lighting check calls most studio
    photos on white "washed out", and those are the best ones for this."""
    luma = np.asarray(image.convert("L").resize((128, 128)), dtype=np.float32)
    return float(np.percentile(luma, 95)) < DARK_LUMA


@dataclass
class PhotoDecision:
    status: str
    reasons: list[str] = field(default_factory=list)
    tips: list[str] = field(default_factory=list)
    measures: dict[str, float] = field(default_factory=dict)

    def payload(self) -> dict:
        return {
            "status": self.status,
            "reasons": [{"code": code, "message": REASONS[code]} for code in self.reasons],
            "tips": [{"code": code, "message": TIPS[code]} for code in self.tips],
            "measures": self.measures,
            "check_version": MODEL_VERSION,
        }


def _small(label_map: np.ndarray, max_side: int = 256) -> np.ndarray:
    """Shares and shapes don't need full resolution."""
    height, width = label_map.shape
    scale = min(1.0, max_side / max(height, width))
    size = (max(1, round(width * scale)), max(1, round(height * scale)))
    image = Image.fromarray(label_map.astype(np.uint8))
    return np.asarray(image.resize(size, Image.Resampling.NEAREST))


def _filled(mask: np.ndarray) -> np.ndarray:
    """The mask with its holes closed: everything the outside can't reach."""
    outside, _ = label_components(~np.pad(mask, 1))
    return (outside != outside[0, 0])[1:-1, 1:-1]


def _person_share(labels: np.ndarray) -> float:
    """How much of the photo is a person. A face printed on a T-shirt has
    fabric all around it, so it doesn't count."""
    body = np.isin(labels, (HAIR, FACE, *LIMBS))
    return float((body & ~_filled(np.isin(labels, CLOTHES))).mean())


def _separate_items(labels: np.ndarray) -> int:
    """Large objects that don't touch each other."""
    components, count = label_components(dilate(erode(labels != 0, 1), 1))
    if count == 0:
        return 0
    areas = np.bincount(components.ravel())[1:]
    return int((areas >= areas.max() * SEPARATE_ITEM).sum())


def _cut_off(garment: np.ndarray) -> bool:
    sides = (garment[0], garment[-1], garment[:, 0], garment[:, -1])
    return any(float(side.mean()) >= CUT_OFF_EDGE for side in sides)


def check_photo(
    label_map: np.ndarray | None,
    *,
    size: tuple[int, int],
    category: str | None,
    too_dark: bool = False,
    garment_group: str | None = None,
    garment_confidence: float = 0.0,
) -> PhotoDecision:
    """`size` is the photo's (width, height). `garment_group` is what the type
    model called the garment, if it ran."""
    category = (category or "").strip().lower()
    clothing = category in CLOTHING_CATEGORIES
    if min(size) < MIN_SIDE:
        return PhotoDecision("rejected", ["too_small"])
    if too_dark:
        return PhotoDecision("rejected", ["too_dark"])
    if label_map is None:
        return PhotoDecision("rejected" if clothing else "approved", ["no_garment"] if clothing else [])

    labels = _small(label_map)
    share = {label: float((labels == label).mean()) for label in (*CLOTHES, *SHOES)}
    upper, dress = share[UPPER], share[DRESS]
    lower = sum(share[label] for label in LOWER)
    clothes = upper + lower + dress
    person = _person_share(labels)
    worn = person >= MIN_PERSON
    larger = max(upper, lower)
    second = min(upper, lower) / larger if larger else 0.0
    measures = {
        "upper": round(upper, 4),
        "lower": round(lower, 4),
        "dress": round(dress, 4),
        "person": round(person, 4),
        "second": round(second, 4),
    }

    def answer(status: str, *reasons: str, tips: tuple[str, ...] = ()) -> PhotoDecision:
        return PhotoDecision(status, list(reasons), list(tips), measures)

    # A top and a bottom together, larger than any dress label next to them.
    two_garments = larger >= dress and larger >= MIN_GARMENT / 2
    if worn and two_garments and second >= SECOND_GARMENT:
        # SegFormer has no jumpsuit label: it paints one as a top and trousers.
        return answer("review", "maybe_outfit") if category == "dresses" else answer("rejected", "full_outfit")
    if not clothing:
        # SegFormer can't name shoes, bags or jewelry lying alone, so outfits
        # are all it can rule out here.
        return answer("approved")

    if clothes < MIN_GARMENT:
        return answer("rejected", "no_garment" if clothes < 0.01 else "too_far")
    if not worn:
        apart = _separate_items(labels) > 1
        if two_garments and second >= UNCLEAR_SECOND:
            shoes = sum(share[label] for label in SHOES) >= MIN_SHOES
            if shoes or second >= (CLEAR_SECOND_APART if apart else CLEAR_SECOND):
                return answer("rejected", "full_outfit")
            return answer("review", "several_items" if apart else "maybe_outfit")
        if apart:
            return answer("review", "several_items")
    elif category == "dresses" and dress and SECOND_GARMENT < upper / dress:
        return answer("review", "maybe_outfit")

    expected = CATEGORY_GROUPS[category]
    if garment_group and garment_group not in expected and garment_confidence >= SURE_TYPE:
        return answer("review", "category_mismatch")

    tips = []
    if worn:
        tips.append("worn")
    if _cut_off(np.isin(labels, CLOTHES)):
        tips.append("cut_off")
    return answer("approved", tips=tuple(tips))
