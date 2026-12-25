from __future__ import annotations

import io
from types import SimpleNamespace

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image, ImageFilter

from inference.api import create_app
from quality.person_photo import (
    FEET_LABEL_IDS,
    HEAD_LABEL_IDS,
    PersonDetection,
    TIPS,
    check_person_photo,
    compute_crop_box,
)


def _sharp_photo(width: int = 300, height: int = 400) -> Image.Image:
    """High-contrast textured RGB image that passes lighting and blur checks."""
    rng = np.random.default_rng(42)
    base = np.full((height, width, 3), 135, dtype=np.uint8)
    # Checkerboard texture inside the person region gives high Laplacian variance.
    yy, xx = np.indices((height, width))
    stripes = (((xx // 4) + (yy // 4)) % 2) * 50
    noise = rng.integers(0, 15, size=(height, width), dtype=np.uint8)
    for c in range(3):
        base[:, :, c] = np.clip(110 + stripes + noise, 0, 255).astype(np.uint8)
    return Image.fromarray(base, mode="RGB")


def _full_body_label_map(
    height: int = 400,
    width: int = 300,
    *,
    include_head: bool = True,
    include_feet: bool = True,
) -> np.ndarray:
    labels = np.zeros((height, width), dtype=np.int32)
    if include_head:
        labels[30:90, 110:190] = HEAD_LABEL_IDS[1]  # Face
    if include_feet:
        labels[320:370, 110:190] = FEET_LABEL_IDS[0]  # Left-shoe
    return labels


def _png_bytes(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def test_no_person_blocks():
    photo = _sharp_photo()
    result = check_person_photo(photo, detector=lambda _img: [])
    assert result["ok"] is False
    assert result["blocking"] is True
    assert result["issue"] == "no_person"
    assert result["tip"] == TIPS["no_person"]
    assert result["person_box"] is None
    assert result["crop_box"] == [0.0, 0.0, 1.0, 1.0]


def test_multiple_people_blocks_and_ignores_tiny_background_person():
    photo = _sharp_photo()
    two_people = [
        PersonDetection(box=(0.1, 0.1, 0.35, 0.75), score=0.92),
        PersonDetection(box=(0.55, 0.15, 0.3, 0.7), score=0.85),
    ]
    blocked = check_person_photo(photo, detector=lambda _img: two_people)
    assert blocked["ok"] is False
    assert blocked["blocking"] is True
    assert blocked["issue"] == "multiple_people"
    assert blocked["tip"] == TIPS["multiple_people"]

    one_plus_tiny = [
        PersonDetection(box=(0.25, 0.08, 0.5, 0.84), score=0.95),
        PersonDetection(box=(0.02, 0.7, 0.08, 0.10), score=0.80),  # < 15% height
    ]
    ok = check_person_photo(
        photo,
        detector=lambda _img: one_plus_tiny,
        label_map=_full_body_label_map(),
    )
    assert ok["ok"] is True
    assert ok["blocking"] is False
    assert ok["issue"] is None


def test_one_person_ok():
    photo = _sharp_photo(300, 400)
    detections = [PersonDetection(box=(0.2, 0.08, 0.6, 0.84), score=0.94)]
    result = check_person_photo(
        photo,
        detector=lambda _img: detections,
        label_map=_full_body_label_map(400, 300),
    )
    assert result == {
        "ok": True,
        "blocking": False,
        "issue": None,
        "tip": "",
        "person_box": [0.2, 0.08, 0.6, 0.84],
        "crop_box": [0.0, 0.0, 1.0, 1.0],
    }


def test_too_small_warns():
    photo = _sharp_photo()
    detections = [PersonDetection(box=(0.3, 0.25, 0.4, 0.45), score=0.9)]
    result = check_person_photo(
        photo,
        detector=lambda _img: detections,
        label_map=_full_body_label_map(),
    )
    assert result["ok"] is False
    assert result["blocking"] is False
    assert result["issue"] == "too_small"
    assert result["tip"] == TIPS["too_small"]


def test_feet_cut_off_by_edge_or_missing_segformer_label():
    photo = _sharp_photo()

    # Case 1: box touches bottom edge (within 2%)
    edge_result = check_person_photo(
        photo,
        detector=lambda _img: [PersonDetection(box=(0.2, 0.1, 0.6, 0.89), score=0.91)],
        label_map=_full_body_label_map(),
    )
    assert edge_result["ok"] is False
    assert edge_result["blocking"] is False
    assert edge_result["issue"] == "cut_off"
    assert edge_result["tip"] == TIPS["cut_off_feet"]

    # Case 2: box away from edge, but SegFormer sees no shoe/leg at bottom
    seg_result = check_person_photo(
        photo,
        detector=lambda _img: [PersonDetection(box=(0.2, 0.1, 0.6, 0.8), score=0.91)],
        label_map=_full_body_label_map(include_feet=False),
    )
    assert seg_result["ok"] is False
    assert seg_result["blocking"] is False
    assert seg_result["issue"] == "cut_off"
    assert seg_result["tip"] == TIPS["cut_off_feet"]


def test_head_cut_off_warns_with_head_tip():
    photo = _sharp_photo()
    result = check_person_photo(
        photo,
        detector=lambda _img: [PersonDetection(box=(0.2, 0.01, 0.6, 0.8), score=0.91)],
        label_map=_full_body_label_map(),
    )
    assert result["ok"] is False
    assert result["blocking"] is False
    assert result["issue"] == "cut_off"
    assert result["tip"] == TIPS["cut_off_head"]


def test_too_dark_warns():
    dark = Image.new("RGB", (300, 400), (8, 8, 8))
    detections = [PersonDetection(box=(0.2, 0.08, 0.6, 0.84), score=0.9)]
    result = check_person_photo(
        dark,
        detector=lambda _img: detections,
        label_map=_full_body_label_map(),
    )
    assert result["ok"] is False
    assert result["blocking"] is False
    assert result["issue"] == "too_dark"
    assert result["tip"] == TIPS["too_dark"]


def test_blurry_warns():
    blurred = _sharp_photo().filter(ImageFilter.GaussianBlur(radius=8))
    detections = [PersonDetection(box=(0.2, 0.08, 0.6, 0.84), score=0.9)]
    result = check_person_photo(
        blurred,
        detector=lambda _img: detections,
        label_map=_full_body_label_map(),
    )
    assert result["ok"] is False
    assert result["blocking"] is False
    assert result["issue"] == "blurry"
    assert result["tip"] == TIPS["blurry"]


def test_compute_crop_box_matches_center_3_to_4():
    assert compute_crop_box(768, 1024) == [0.0, 0.0, 1.0, 1.0]
    # Wide 4:3 image (400 x 300) -> keeps 225 x 300 in center (w = 0.5625, x = 0.2188)
    assert compute_crop_box(400, 300) == [0.2188, 0.0, 0.5625, 1.0]
    # Tall 9:16 image (900 x 1600) -> keeps 900 x 1200 in center (h = 0.75, y = 0.125)
    assert compute_crop_box(900, 1600) == [0.0, 0.125, 1.0, 0.75]


def test_http_endpoint_person_check():
    fake_segmenter = SimpleNamespace(
        segment=lambda _img: SimpleNamespace(label_map=_full_body_label_map(400, 300))
    )
    fake_pipeline = SimpleNamespace(segmenter=fake_segmenter)
    fake_detector = lambda _img: [PersonDetection(box=(0.2, 0.08, 0.6, 0.84), score=0.93)]
    app = create_app(pipeline=fake_pipeline, person_detector=fake_detector)
    client = TestClient(app)

    response = client.post(
        "/v1/person/check",
        files={"image": ("me.png", _png_bytes(_sharp_photo(300, 400)), "image/png")},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["blocking"] is False
    assert body["issue"] is None
    assert body["crop_box"] == [0.0, 0.0, 1.0, 1.0]
