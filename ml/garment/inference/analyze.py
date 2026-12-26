"""One photo in, everything the closet upload screen needs out.

Lighting, type, color, pattern and texture come back together from the same
warm process. Color, pattern and texture reuse the type model's garment box
and SegFormer mask, so the background doesn't vote on color.

Before this, the app asked for the type here and then asked Nest for color,
pattern and texture. Nest checked lighting again and started a new Python
process that reloaded FashionCLIP and the pattern and texture models for every
photo, which was the long second wait.
"""

from __future__ import annotations

import sys
import time
from pathlib import Path
from types import ModuleType

from PIL import Image

from quality.lighting import score_lighting

COLOR_PATTERN_DIR = Path(__file__).resolve().parents[1] / "color_pattern"


class BadLighting(Exception):
    def __init__(self, lighting: dict) -> None:
        super().__init__(lighting.get("guidance") or "Lighting is too poor to read this photo.")
        self.lighting = lighting


def color_pattern_module() -> ModuleType:
    """color_pattern/pipeline.py, imported the same way the appearance route does."""
    folder = str(COLOR_PATTERN_DIR)
    if folder not in sys.path:
        sys.path.insert(0, folder)
    import pipeline as cp_pipeline

    return cp_pipeline


def analyze_photo(type_pipeline, photo: Image.Image, *, k: int = 6, include_embedding: bool = False) -> dict:
    """Lighting gate, then type, then appearance on the type's box and mask.

    Raises BadLighting when the photo should be retaken. A failure in the
    appearance step does not throw away the type: it comes back as
    appearance.status "failed" next to a normal type result.
    """
    started = time.perf_counter()
    rgb = photo.convert("RGB")

    lighting = score_lighting(rgb)
    if not lighting["ok"]:
        raise BadLighting(lighting)

    typed = type_pipeline.predict_image(rgb, include_embedding=include_embedding, include_mask=True)
    type_ms = (time.perf_counter() - started) * 1000

    cp = color_pattern_module()
    try:
        appearance = cp._join_type(rgb, typed, k)
    except Exception as error:  # noqa: BLE001 - the type is still worth returning
        appearance = {
            "status": "failed",
            "garments": [],
            "model_version": getattr(cp, "MODEL_VERSION", None),
            "error": str(error),
        }

    # The mask is only needed in here; it is large, so the phone doesn't get it.
    result = {key: value for key, value in typed.items() if key != "mask"}
    # The box is in these pixels (after the phone's rotation tag is applied).
    result["image_size"] = [rgb.width, rgb.height]
    result["lighting"] = lighting
    result["appearance"] = appearance
    total_ms = (time.perf_counter() - started) * 1000
    result["timing_ms"] = {
        "type": round(type_ms),
        "look": round(total_ms - type_ms),
        "total": round(total_ms),
    }
    return result


def warm_up(type_pipeline) -> None:
    """Load every model once so the first real photo is as fast as the rest."""
    canvas = Image.new("RGB", (256, 256), (200, 200, 200))
    canvas.paste((40, 60, 120), (64, 48, 192, 224))
    type_pipeline.predict_image(canvas, include_embedding=False, include_mask=True)
    cp = color_pattern_module()
    box = [64.0, 48.0, 192.0, 224.0]
    cp.classify_pattern(canvas, box=box)
    cp.classify_texture(canvas, box=box)
    # The closet cutout model, so the first save is fast too (downloads it if missing).
    from quality.matting import shared_matter

    matter = shared_matter()
    if matter.available or matter.try_download():
        matter.predict(canvas)
    # Full-body person detector for See it on me (/v1/person/check).
    from quality.person_photo import shared_person_detector

    shared_person_detector().detect(canvas)
