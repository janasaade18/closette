"""Everything /garments/save needs, from one photo: lighting, garment and cutout.

Runs inside the warm ML service (POST /v1/garments/save-prep) so saving
doesn't reload FashionCLIP, SegFormer and BiRefNet for every piece. The CLI
(`python -m quality.cli photo.jpg --mode prepare`) uses the same code as a
cold fallback.

When the app sends `known` (what the user confirmed on the upload screen),
type, color, pattern and texture are taken from it as they are: the type and
appearance models don't run again, and the user's edits are what gets saved.
SegFormer still runs once, to tell the cutout which object is the garment.
"""

from __future__ import annotations

import io
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

from PIL import Image

from quality.garment_cutout import CutoutFailed, build_cutout
from quality.matting import log
from quality.lighting import score_lighting

GARMENT_ROOT = Path(__file__).resolve().parents[1]
COLOR_PATTERN = GARMENT_ROOT / "color_pattern"
MODEL_VERSION = "color-pattern-v2"
KNOWN_FIELDS = ("category", "subcategory", "confidence", "color", "pattern", "texture")
# Closet cutouts are shown at phone size, so 1280 px is plenty. As WebP this is
# about 50-150 KB instead of 2-6 MB as a full-size PNG, which matters on a slow
# connection: the cutout is uploaded to Supabase on every save and downloaded
# again by every phone that shows the closet.
CUTOUT_MAX_SIDE = 1280
CUTOUT_WEBP_QUALITY = 90
JEWELRY = {"necklace", "earrings"}
BAD_CUTOUT = "We couldn't cut this piece out cleanly. Lay it alone on a plain surface and take the photo again."


def encode_cutout(cutout: Image.Image) -> tuple[bytes, str]:
    """The closet file for a cutout: (bytes, MIME type).

    CLOSETTE_CUTOUT_FORMAT=png keeps the old full-size PNG.
    """
    buffer = io.BytesIO()
    if os.environ.get("CLOSETTE_CUTOUT_FORMAT", "webp").strip().lower() == "png":
        cutout.save(buffer, "PNG")
        return buffer.getvalue(), "image/png"
    image = cutout.convert("RGBA")
    image.thumbnail((CUTOUT_MAX_SIDE, CUTOUT_MAX_SIDE), Image.Resampling.LANCZOS)
    image.save(buffer, "WEBP", quality=CUTOUT_WEBP_QUALITY, alpha_quality=95, method=4)
    return buffer.getvalue(), "image/webp"


@dataclass
class SavePrep:
    payload: dict
    cutout: Image.Image | None
    source: bytes | None = None


def _color_pattern():
    for folder in (str(COLOR_PATTERN), str(GARMENT_ROOT)):
        if folder not in sys.path:
            sys.path.insert(0, folder)
    import pipeline as cp_pipeline

    return cp_pipeline


def _box(value) -> list[float] | None:
    if isinstance(value, (list, tuple)) and len(value) == 4:
        try:
            return [float(item) for item in value]
        except (TypeError, ValueError):
            return None
    return None


def _complete_color(color):
    """Fill in what the app left out of a color the user confirmed.

    A color picked by name gets its family and the palette's swatch. A family
    picked without a shade gets the shade nearest to the detected hex.
    """
    if not isinstance(color, dict) or not isinstance(color.get("primary"), dict):
        return color
    _color_pattern()
    from color import hex_to_lab, name_color
    from palette import FAMILIES, SHADE_FAMILY, SWATCHES, shade_named

    primary = dict(color["primary"])
    family = primary.get("family")
    shade = shade_named(primary.get("name"))
    if family in FAMILIES and shade not in FAMILIES[family]:
        value = str(primary.get("hex") or "")
        readable = re.fullmatch(r"#[0-9A-Fa-f]{6}", value)
        shade = name_color(hex_to_lab(value), family)[1] if readable else next(iter(FAMILIES[family]))
    if shade is None:
        return color
    primary.update(name=shade, family=SHADE_FAMILY[shade])
    primary["hex"] = primary.get("hex") or SWATCHES[shade]
    return {**color, "primary": primary}


def _from_known(known: dict, localization) -> dict | None:
    if not known.get("subcategory"):
        return None
    garment = {field: known.get(field) for field in KNOWN_FIELDS}
    garment["color"] = _complete_color(garment["color"])
    garment["group"] = garment["category"]
    garment["type"] = garment["subcategory"]
    box = _box(known.get("box"))
    if box is None and localization is not None:
        box = [float(value) for value in localization.bbox]
    garment["box"] = box
    return garment


def cutout_kind(garment: dict | None) -> str:
    """Pieces of the same kind get the same cutout, whatever else the user edits."""
    if str((garment or {}).get("subcategory") or "") in JEWELRY:
        return "jewelry"
    footwear = str((garment or {}).get("category") or "").strip().lower() == "footwear"
    return "footwear" if footwear else "other"


def with_known(prepared: dict, known: dict) -> dict:
    """A cutout made earlier, with what the user confirmed since."""
    if prepared.get("status") != "success":
        return dict(prepared)
    garment = _from_known(known, None)
    if garment is None:
        return dict(prepared)
    garment["box"] = garment["box"] or prepared["garments"][0].get("box")
    return {
        **prepared,
        "garments": [garment],
        "type_model_version": known.get("type_model_version") or prepared.get("type_model_version"),
    }


def prepare_save(type_pipeline, image: Image.Image, *, known: dict | None = None, k: int = 6) -> SavePrep:
    image = image.convert("RGB")
    lighting = score_lighting(image)
    if not lighting["ok"]:
        return SavePrep(
            {"status": "bad_lighting", "reason": "bad_lighting", "lighting": lighting, "garments": []},
            None,
        )

    # One SegFormer pass at full resolution, shared by the type model and the cutout.
    localization = None
    segmenter = getattr(type_pipeline, "segmenter", None)
    if segmenter is not None:
        try:
            localization = segmenter.segment(image)
        except Exception:  # noqa: BLE001 - the cutout can still run on the box
            localization = None

    garment = _from_known(known, localization) if known else None
    type_model_version = known.get("type_model_version") if known else None
    if garment is None:
        cp = _color_pattern()
        typed = type_pipeline.predict_image(
            image, include_embedding=False, include_mask=True, localization=localization
        )
        status = typed.get("status") or "unclear"
        type_model_version = typed.get("model_version")
        if status == "unclear" or not typed.get("bbox") or not typed.get("subcategory"):
            return SavePrep(
                {
                    "status": status,
                    "reason": typed.get("reason") or "no_garment",
                    "lighting": lighting,
                    "garments": [],
                    "model_version": MODEL_VERSION,
                    "type_model_version": type_model_version,
                },
                None,
            )
        garment = cp._describe(image, cp._item_from_type(typed), k)

    kind = cutout_kind(garment)
    if kind == "jewelry":
        # SegFormer has no jewelry label. Whatever it called one earring would
        # make the cutout drop the other, so the matte decides alone.
        localization = None
    if localization is not None:
        mask, label_map, core = localization.mask, localization.label_map, localization.core_mask()
        foreground = localization.foreground
    else:
        mask, label_map, core, foreground = None, None, None, None
    try:
        cutout = build_cutout(
            image,
            garment_mask=mask,
            label_map=label_map,
            garment_core=core,
            foreground=foreground,
            footwear=kind == "footwear",
            jewelry=kind == "jewelry",
        )
    except CutoutFailed as error:
        log(f"No cutout: {error}")
        return SavePrep(
            {
                "status": "bad_cutout",
                "reason": "bad_cutout",
                "message": BAD_CUTOUT,
                "lighting": lighting,
                "garments": [],
                "model_version": MODEL_VERSION,
                "type_model_version": type_model_version,
            },
            None,
        )
    return SavePrep(
        {
            "status": "success",
            "reason": None,
            "lighting": lighting,
            "garments": [garment],
            "cutout_method": cutout.method,
            "cutout_warnings": cutout.warnings,
            "model_version": MODEL_VERSION,
            "type_model_version": type_model_version,
        },
        cutout.image,
        cutout.source,
    )
