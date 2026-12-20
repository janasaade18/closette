"""FashionCLIP zero-shot scorer for garment pattern and fabric texture.

Reuses the local FashionCLIP weights already stored at
ml/garment/weights/fashion-clip/ for garment type classification.

Design choices:
- Pattern prompts cover all 11 visual pattern classes (including abstract_print)
  without color shortcuts (no "green/brown" in camouflage) and with explicit
  specificity for animal_print, color_block, and polka_dot.
- Texture prompts describe fabric surface properties ONLY (weave, sheen, drape,
  pile, opacity) — no garment-silhouette words ("dress", "hoodie", "jeans") —
  and blend the full masked crop with an interior silhouette-free fabric patch.
- Logits are temperature-calibrated (FashionCLIP's raw ~100 retrieval logit
  scale makes 8–11 way softmax overly peaky), producing honest abstention on
  ambiguous or distant photos.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image

FASHIONCLIP_DIR = Path(__file__).resolve().parents[1] / "weights" / "fashion-clip"

PATTERN_PROMPTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "solid",
        (
            "plain solid single-color garment",
            "minimalist monochrome plain fabric",
            "uniform one-color clothing",
        ),
    ),
    (
        "striped",
        (
            "striped garment with repeating parallel lines",
            "horizontal or vertical pinstripes fabric",
        ),
    ),
    (
        "checked",
        (
            "gingham checked garment with small even squares",
            "checkerboard or houndstooth square grid fabric",
        ),
    ),
    (
        "plaid",
        (
            "plaid tartan flannel garment",
            "multicolored tartan plaid crisscrossing stripes",
        ),
    ),
    (
        "polka_dot",
        (
            "polka dot garment covered in evenly spaced round circular dots",
            "all-over repeating circular polka dots print",
        ),
    ),
    (
        "floral",
        (
            "floral print garment covered in flowers and botanical leaves",
            "botanical blossom flower garden print fabric",
        ),
    ),
    (
        "graphic_print",
        (
            "garment with a large bold printed graphic artwork, cartoon, or big slogan text across the front",
            "bold screen-printed illustration or large lettering graphic print",
        ),
    ),
    (
        "abstract_print",
        (
            "abstract print garment with modern geometric shapes, tie-dye, or painterly splashes",
            "all-over geometric, optical, or non-representational abstract art pattern fabric",
        ),
    ),
    (
        "animal_print",
        (
            "leopard print or cheetah spots wildlife animal fur print",
            "zebra stripes or snakeskin scales animal print fabric",
        ),
    ),
    (
        "camouflage",
        (
            "military camouflage pattern with irregular overlapping tactical blotches",
            "army camo splotch print fabric",
        ),
    ),
    (
        "color_block",
        (
            "color-block garment sewn from two or three large contrasting solid color panels",
            "bold geometric color-blocked sections of contrasting solid colors",
        ),
    ),
)

# Strictly fabric properties (weave, sheen, pile, opacity, drape) — NO garment types.
TEXTURE_PROMPTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "denim",
        (
            "indigo or washed heavy diagonal-twill denim fabric",
            "rugged woven cotton denim twill texture",
        ),
    ),
    (
        "cotton",
        (
            "soft matte cotton jersey, cotton poplin, or fleece sweat fabric",
            "everyday matte woven cotton or linen cloth texture",
        ),
    ),
    (
        "leather",
        (
            "genuine leather hide or matte suede material",
            "pebbled or grained leather surface",
        ),
    ),
    (
        "fur",
        (
            "fluffy shaggy long-pile animal fur or shearling pelt",
            "thick plush faux fur hair texture",
        ),
    ),
    (
        "knit",
        (
            "knitted wool yarn, ribbed knitwear, or chunky cable-knit weave",
            "textured knitted yarn loops fabric",
        ),
    ),
    (
        "chiffon",
        (
            "sheer translucent see-through chiffon, tulle, or lace mesh fabric",
            "transparent airy gossamer chiffon textile",
        ),
    ),
    (
        "silk",
        (
            "glossy shiny lustrous silk satin fabric with bright specular sheen",
            "reflective liquid-sheen satin silk textile",
        ),
    ),
    (
        "other",
        (
            "waterproof nylon windbreaker shell, quilted puffer fabric, or technical synthetic",
            "structured tailored suiting, corduroy, or velvet textile",
        ),
    ),
)

# Zero-parameter text-prototype centering removes the shared "garment photo"
# mean vector across classes in each head, eliminating per-class prompt norm
# and cosine-offset bias without fitting parameters to any evaluation split.
TEXT_CENTER_ALPHA = 0.8

# Calibrated on the disjoint 60-photo calibration split (zero overlap with eval sets).
# Effective logit scales account for the wider discriminative cosine spread
# produced by text-prototype centering.
PATTERN_LOGIT_SCALE = 32.0
TEXTURE_LOGIT_SCALE = 18.0

MIN_PATTERN_CONFIDENCE = 0.28
MIN_PATTERN_SOLID_CONFIDENCE = 0.22
MIN_PATTERN_MARGIN = 0.05

MIN_TEXTURE_CONFIDENCE = 0.28
MIN_TEXTURE_MARGIN = 0.05

TEXTURE_PATCH_WEIGHT_MIN = 0.20
TEXTURE_PATCH_WEIGHT_MAX = 0.55
TEXTURE_PATCH_MIN_PX = 24
TEXTURE_PATCH_FULL_PX = 96

_MODEL = None
_PROCESSOR = None
_DEVICE = None
_UNAVAILABLE = False
_TEXT_CACHE: dict[str, tuple[tuple[str, ...], object]] = {}


def classify_pattern_clip(
    image: Image.Image,
    *,
    fabric_patch: Image.Image | None = None,
) -> dict | None:
    # Pattern needs global garment layout (e.g. graphic placement, color blocks);
    # use the full masked garment crop.
    _ = fabric_patch
    scored = _score(
        image,
        None,
        "pattern",
        PATTERN_PROMPTS,
        logit_scale=PATTERN_LOGIT_SCALE,
    )
    if scored is None:
        return None
    label, confidence, margin, second_label, second_conf = scored
    floor = MIN_PATTERN_SOLID_CONFIDENCE if label == "solid" else MIN_PATTERN_CONFIDENCE
    if confidence < floor or margin < MIN_PATTERN_MARGIN:
        return {
            "primary": "unknown",
            "confidence": round(confidence, 4),
            "top_label": label,
            "second_label": second_label,
            "second_confidence": round(second_conf, 4),
            "margin": round(margin, 4),
        }
    return {
        "primary": label,
        "confidence": round(confidence, 4),
        "top_label": label,
        "second_label": second_label,
        "second_confidence": round(second_conf, 4),
        "margin": round(margin, 4),
    }


def _adaptive_patch_weight(fabric_patch: Image.Image | None) -> float:
    """Scale interior-patch weight by patch pixel resolution.

    Close-up and flat-lay garments yield sharp >=96 px interior fabric patches
    where weave/sheen/pile are clear; distant full-body photos yield tiny
    patches that lose weave detail when upscaled to 224x224.
    """
    if fabric_patch is None:
        return 0.0
    patch_px = min(fabric_patch.size)
    span = max(1, TEXTURE_PATCH_FULL_PX - TEXTURE_PATCH_MIN_PX)
    ratio = float(np.clip((patch_px - TEXTURE_PATCH_MIN_PX) / span, 0.0, 1.0))
    return TEXTURE_PATCH_WEIGHT_MIN + ratio * (TEXTURE_PATCH_WEIGHT_MAX - TEXTURE_PATCH_WEIGHT_MIN)


def classify_texture_clip(
    image: Image.Image,
    *,
    fabric_patch: Image.Image | None = None,
) -> dict | None:
    # Blend full masked crop (drape/context) with silhouette-free interior fabric patch,
    # adapting the patch weight to the extracted patch's actual pixel resolution.
    scored = _score(
        image,
        fabric_patch,
        "texture",
        TEXTURE_PROMPTS,
        logit_scale=TEXTURE_LOGIT_SCALE,
        patch_weight=_adaptive_patch_weight(fabric_patch),
    )
    if scored is None:
        return None
    label, confidence, margin, second_label, second_conf = scored
    if confidence < MIN_TEXTURE_CONFIDENCE or margin < MIN_TEXTURE_MARGIN:
        return {
            "primary": "unknown",
            "confidence": round(confidence, 4),
            "top_label": label,
            "second_label": second_label,
            "second_confidence": round(second_conf, 4),
            "margin": round(margin, 4),
        }
    return {
        "primary": label,
        "confidence": round(confidence, 4),
        "top_label": label,
        "second_label": second_label,
        "second_confidence": round(second_conf, 4),
        "margin": round(margin, 4),
    }


def _score(
    image: Image.Image,
    patch: Image.Image | None,
    cache_key: str,
    prompt_groups: tuple[tuple[str, tuple[str, ...]], ...],
    *,
    logit_scale: float,
    patch_weight: float = 0.0,
) -> tuple[str, float, float, str, float] | None:
    model, processor, device = _load()
    if model is None or processor is None:
        return None
    import torch

    labels, text_embeddings = _text_embeddings(cache_key, prompt_groups, model, processor, device)
    images = [image.convert("RGB")]
    use_patch = patch is not None and patch_weight > 0.0
    if use_patch:
        images.append(patch.convert("RGB"))

    inputs = processor(images=images, return_tensors="pt")
    inputs = {key: value.to(device) for key, value in inputs.items()}
    with torch.no_grad():
        image_features = model.get_image_features(**inputs)
        if not isinstance(image_features, torch.Tensor):
            image_features = image_features.pooler_output
        image_features = image_features / image_features.norm(dim=-1, keepdim=True)
        if use_patch and image_features.shape[0] == 2:
            fused = (1.0 - patch_weight) * image_features[0] + patch_weight * image_features[1]
            fused = fused / fused.norm()
            img_vec = fused.unsqueeze(0)
        else:
            img_vec = image_features[:1]

        scale = min(float(model.logit_scale.exp().item()), logit_scale)
        logits = (img_vec @ text_embeddings.T) * scale
        probabilities = logits.softmax(dim=-1)[0].detach().cpu().numpy()

    order = np.argsort(probabilities)[::-1]
    top = int(order[0])
    second = int(order[1]) if len(order) > 1 else top
    top_conf = float(probabilities[top])
    second_conf = float(probabilities[second]) if second != top else 0.0
    margin = top_conf - second_conf if second != top else top_conf
    return labels[top], top_conf, margin, labels[second], second_conf


def _text_embeddings(
    cache_key: str,
    prompt_groups: tuple[tuple[str, tuple[str, ...]], ...],
    model,
    processor,
    device,
):
    cached = _TEXT_CACHE.get(cache_key)
    if cached is not None:
        return cached
    import torch

    labels: list[str] = []
    vectors = []
    for label, texts in prompt_groups:
        inputs = processor(text=list(texts), return_tensors="pt", padding=True)
        inputs = {key: value.to(device) for key, value in inputs.items()}
        with torch.no_grad():
            features = model.get_text_features(**inputs)
            if not isinstance(features, torch.Tensor):
                features = features.pooler_output
            features = features / features.norm(dim=-1, keepdim=True)
            mean = features.mean(dim=0)
            mean = mean / mean.norm()
        labels.append(label)
        vectors.append(mean)

    stacked = torch.stack(vectors, dim=0)
    if TEXT_CENTER_ALPHA > 0.0 and stacked.shape[0] > 1:
        mean_vec = stacked.mean(dim=0, keepdim=True)
        stacked = stacked - TEXT_CENTER_ALPHA * mean_vec
        stacked = stacked / stacked.norm(dim=-1, keepdim=True)
    result = (tuple(labels), stacked)
    _TEXT_CACHE[cache_key] = result
    return result


def _load():
    global _MODEL, _PROCESSOR, _DEVICE, _UNAVAILABLE
    if _MODEL is not None:
        return _MODEL, _PROCESSOR, _DEVICE
    if _UNAVAILABLE:
        return None, None, None
    if not (FASHIONCLIP_DIR / "config.json").exists() or not (
        (FASHIONCLIP_DIR / "model.safetensors").exists()
        or (FASHIONCLIP_DIR / "pytorch_model.bin").exists()
    ):
        _UNAVAILABLE = True
        return None, None, None
    try:
        import torch
        from transformers import CLIPModel, CLIPProcessor
    except ImportError:
        _UNAVAILABLE = True
        return None, None, None

    try:
        _DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        _PROCESSOR = CLIPProcessor.from_pretrained(FASHIONCLIP_DIR, local_files_only=True)
        _MODEL = CLIPModel.from_pretrained(FASHIONCLIP_DIR, local_files_only=True)
        _MODEL.to(_DEVICE)
        _MODEL.eval()
    except Exception:
        _UNAVAILABLE = True
        return None, None, None
    return _MODEL, _PROCESSOR, _DEVICE
