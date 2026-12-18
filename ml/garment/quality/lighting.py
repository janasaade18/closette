"""Fast lighting check for wardrobe capture.

The phone can mirror these metrics on each preview frame.
A fail blocks classify, appearance and save. A warn is a hint: the photo
can still be read, so those paths continue.
"""

from __future__ import annotations

from PIL import Image, ImageFilter
import numpy as np

# Two tiers per check. WARN is a mild issue the photo can survive.
# FAIL is a frame that is actually unreadable.
# TOO_DARK was lowered from the old single cutoff of 55. Raising it would
# reject more indoor photos; the warn line sits at 45 and fail at 25.

# Mean luma. Below WARN is dim; below FAIL is near-black.
TOO_DARK_WARN = 45.0
TOO_DARK_FAIL = 25.0

# Mean luma. Above WARN is bright; above FAIL is washed out.
TOO_BRIGHT_WARN = 215.0
TOO_BRIGHT_FAIL = 238.0

# Std luma, only when the frame is not already bright (mean < 110).
# Below WARN colours look flat; below FAIL there is almost no detail.
LOW_CONTRAST_WARN = 14.0
LOW_CONTRAST_FAIL = 7.0
LOW_CONTRAST_MAX_MEAN = 110.0

# Fraction of pixels with luma < 25.
# WARN at 0.35. FAIL only when most of the frame is crushed AND there is
# no texture AND the mean is very low. Dark fabric with visible weave
# must not fail just because the cloth is black or navy.
SHADOW_CLIP_WARN = 0.35
SHADOW_CLIP_FAIL = 0.65
SHADOW_FAIL_MAX_STD = 12.0
SHADOW_FAIL_MAX_MEAN = 40.0

# Fraction of pixels with luma > 245.
HIGHLIGHT_CLIP_WARN = 0.18
HIGHLIGHT_CLIP_FAIL = 0.45

# Max minus min of the four quadrant means, on a downscaled blurred luma
# so fabric texture does not count as uneven light. Warn only: window or
# side light is normal and never fails by itself.
UNEVEN_WARN = 60.0
UNEVEN_PREVIEW = 64
UNEVEN_BLUR_RADIUS = 1.2

# Overall score under this floor fails even if no single check hit FAIL.
SCORE_FLOOR = 0.25
# Three mild issues together are treated as unusable.
WARN_FAIL_COUNT = 3

ISSUE_ORDER = (
    "too_dark",
    "too_bright",
    "low_contrast",
    "shadow_clip",
    "highlight_clip",
    "uneven_shadow",
)

WARN_GUIDANCE = {
    "too_dark": "A bit dim. Add a lamp if you can.",
    "too_bright": "A little bright. Step out of direct sun if you can.",
    "low_contrast": "Colours look a bit flat. More light will help.",
    "shadow_clip": "Some deep shadows. Soft light from the side helps.",
    "highlight_clip": "A few shiny spots. Softer light helps.",
    "uneven_shadow": "One side is darker. That's fine, but even light reads colours better.",
}

FAIL_GUIDANCE = {
    "too_dark": "Too dark to read this piece. Turn on a light or move near a window.",
    "too_bright": "Too washed out to read this piece. Move out of direct light.",
    "low_contrast": "We can't see the details. Add light and fill the frame with the garment.",
    "shadow_clip": "Too dark to read this piece. Turn on a light or move near a window.",
    "highlight_clip": "Too washed out to read this piece. Move out of direct light.",
}

GOOD_GUIDANCE = "Lighting looks good."


def score_lighting(image: Image.Image) -> dict:
    rgb = np.asarray(image.convert("RGB"), dtype=np.float32)
    if rgb.size == 0 or rgb.shape[0] < 8 or rgb.shape[1] < 8:
        return _result(
            ok=False,
            score=0.0,
            severity="fail",
            issues=["too_dark"],
            blocking=["too_dark"],
            warnings=[],
            guidance=FAIL_GUIDANCE["too_dark"],
            metrics={},
        )

    # Rec. 601 luma, same idea the phone can compute from preview Y.
    luma = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    mean = float(luma.mean())
    std = float(luma.std())
    shadow_frac = float((luma < 25).mean())
    highlight_frac = float((luma > 245).mean())
    uneven = _regional_uneven(luma)

    levels = _levels(mean, std, shadow_frac, highlight_frac, uneven)
    blocking = [issue for issue in ISSUE_ORDER if levels.get(issue) == "fail"]
    warnings = [issue for issue in ISSUE_ORDER if levels.get(issue) == "warn"]
    issues = [issue for issue in ISSUE_ORDER if issue in blocking or issue in warnings]

    score = _score(mean, std, shadow_frac, highlight_frac, uneven, levels)
    if blocking or score < SCORE_FLOOR or len(warnings) >= WARN_FAIL_COUNT:
        severity = "fail"
    elif warnings:
        severity = "warn"
    else:
        severity = "good"

    return _result(
        ok=severity != "fail",
        score=round(score, 4),
        severity=severity,
        issues=issues,
        blocking=blocking,
        warnings=warnings,
        guidance=_guidance(severity, blocking, warnings),
        metrics={
            "mean_luma": round(mean, 2),
            "std_luma": round(std, 2),
            "shadow_frac": round(shadow_frac, 4),
            "highlight_frac": round(highlight_frac, 4),
            "uneven": round(uneven, 2),
        },
    )


def _levels(
    mean: float,
    std: float,
    shadow_frac: float,
    highlight_frac: float,
    uneven: float,
) -> dict[str, str]:
    levels: dict[str, str] = {}
    if mean < TOO_DARK_FAIL:
        levels["too_dark"] = "fail"
    elif mean < TOO_DARK_WARN:
        levels["too_dark"] = "warn"

    if mean > TOO_BRIGHT_FAIL:
        levels["too_bright"] = "fail"
    elif mean > TOO_BRIGHT_WARN:
        levels["too_bright"] = "warn"

    # Flat frames only matter when the photo is not already bright.
    if mean < LOW_CONTRAST_MAX_MEAN:
        if std < LOW_CONTRAST_FAIL:
            levels["low_contrast"] = "fail"
        elif std < LOW_CONTRAST_WARN:
            levels["low_contrast"] = "warn"

    if (
        shadow_frac >= SHADOW_CLIP_FAIL
        and std < SHADOW_FAIL_MAX_STD
        and mean < SHADOW_FAIL_MAX_MEAN
    ):
        levels["shadow_clip"] = "fail"
    elif shadow_frac >= SHADOW_CLIP_WARN:
        levels["shadow_clip"] = "warn"

    if highlight_frac >= HIGHLIGHT_CLIP_FAIL:
        levels["highlight_clip"] = "fail"
    elif highlight_frac >= HIGHLIGHT_CLIP_WARN:
        levels["highlight_clip"] = "warn"

    if uneven >= UNEVEN_WARN:
        levels["uneven_shadow"] = "warn"
    return levels


def _guidance(severity: str, blocking: list[str], warnings: list[str]) -> str:
    """One sentence for the most important issue. Fail beats warn."""
    if severity == "good":
        return GOOD_GUIDANCE
    if blocking:
        return FAIL_GUIDANCE[blocking[0]]
    if severity == "fail" and warnings:
        # Score floor or three mild issues: the frame is blocked, so use
        # the fail sentence for the top warning when one exists.
        top = warnings[0]
        return FAIL_GUIDANCE.get(top, WARN_GUIDANCE[top])
    if warnings:
        return WARN_GUIDANCE[warnings[0]]
    return FAIL_GUIDANCE["too_dark"]


def _result(
    ok: bool,
    score: float,
    severity: str,
    issues: list[str],
    blocking: list[str],
    warnings: list[str],
    guidance: str,
    metrics: dict,
) -> dict:
    return {
        "ok": ok,
        "score": score,
        "severity": severity,
        "issues": issues,
        "blocking": blocking,
        "warnings": warnings,
        "guidance": guidance,
        "metrics": metrics,
    }


def _regional_uneven(luma: np.ndarray) -> float:
    """Quadrant spread after downscale and a light blur, so texture drops out."""
    preview = Image.fromarray(np.clip(luma, 0, 255).astype(np.uint8), mode="L")
    preview = preview.resize(
        (UNEVEN_PREVIEW, UNEVEN_PREVIEW),
        Image.Resampling.BILINEAR,
    )
    preview = preview.filter(ImageFilter.GaussianBlur(radius=UNEVEN_BLUR_RADIUS))
    small = np.asarray(preview, dtype=np.float32)
    height, width = small.shape
    mid_y, mid_x = height // 2, width // 2
    regions = [
        small[:mid_y, :mid_x],
        small[:mid_y, mid_x:],
        small[mid_y:, :mid_x],
        small[mid_y:, mid_x:],
    ]
    means = [float(region.mean()) for region in regions if region.size]
    if len(means) < 2:
        return 0.0
    return float(max(means) - min(means))


def _score(
    mean: float,
    std: float,
    shadow_frac: float,
    highlight_frac: float,
    uneven: float,
    levels: dict[str, str],
) -> float:
    """1.0 is a clear frame. Mild issues cost a little; severe ones cost a lot.

    A normal indoor photo with one mild issue should land around 0.6 to 0.85.
    Uneven light alone cannot push the score under SCORE_FLOOR.
    """
    score = 1.0
    score -= _tier_penalty(levels.get("too_dark"), mild=0.18, severe=0.72)
    score -= _tier_penalty(levels.get("too_bright"), mild=0.16, severe=0.72)
    score -= _tier_penalty(levels.get("low_contrast"), mild=0.14, severe=0.70)
    score -= _tier_penalty(levels.get("shadow_clip"), mild=0.12, severe=0.70)
    score -= _tier_penalty(levels.get("highlight_clip"), mild=0.12, severe=0.70)
    if levels.get("uneven_shadow") == "warn":
        # Cap well above the floor so side light alone stays usable.
        score -= min(0.12, 0.06 + (uneven - UNEVEN_WARN) / 400.0)

    # Small continuous costs so a metric just inside the warn line is not free,
    # without dragging a clear photo down.
    if TOO_DARK_FAIL <= mean < TOO_DARK_WARN:
        score -= 0.04 * (TOO_DARK_WARN - mean) / (TOO_DARK_WARN - TOO_DARK_FAIL)
    if mean < LOW_CONTRAST_MAX_MEAN and LOW_CONTRAST_FAIL <= std < LOW_CONTRAST_WARN:
        score -= 0.03 * (LOW_CONTRAST_WARN - std) / (LOW_CONTRAST_WARN - LOW_CONTRAST_FAIL)
    if SHADOW_CLIP_WARN * 0.5 <= shadow_frac < SHADOW_CLIP_WARN:
        score -= 0.03
    if HIGHLIGHT_CLIP_WARN * 0.5 <= highlight_frac < HIGHLIGHT_CLIP_WARN:
        score -= 0.03
    return float(max(0.0, min(1.0, score)))


def _tier_penalty(level: str | None, mild: float, severe: float) -> float:
    if level == "fail":
        return severe
    if level == "warn":
        return mild
    return 0.0
