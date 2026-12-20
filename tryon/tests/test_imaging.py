import io
import os
import sys

import pytest
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from engines import MockEngine, RunOptions, build_engine  # noqa: E402
from imaging import (  # noqa: E402
    TARGET_SIZE,
    ImageInputError,
    crop_to_content,
    flatten_on_white,
    load_image,
    prepare_garment,
    prepare_person,
    validate_cloth_type,
)


def png_bytes(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def cutout(size=(300, 400), garment_box=(50, 80, 250, 360), color=(20, 40, 160)):
    """A transparent PNG with a solid garment in the middle, like a closet cutout."""
    image = Image.new("RGBA", size, (0, 0, 0, 0))
    patch = Image.new("RGBA", (garment_box[2] - garment_box[0], garment_box[3] - garment_box[1]), (*color, 255))
    image.paste(patch, garment_box[:2])
    return image


def test_flatten_puts_transparent_pixels_on_white():
    flat = flatten_on_white(cutout())
    assert flat.mode == "RGB"
    assert flat.getpixel((5, 5)) == (255, 255, 255)
    assert flat.getpixel((150, 200)) == (20, 40, 160)


def test_crop_to_content_trims_transparent_margins():
    cropped = crop_to_content(cutout(), pad_ratio=0)
    assert cropped.size == (200, 280)


def test_prepare_garment_returns_model_size_on_white():
    garment = prepare_garment(png_bytes(cutout()))
    assert garment.size == TARGET_SIZE
    assert garment.mode == "RGB"
    assert garment.getpixel((2, 2)) == (255, 255, 255)
    assert garment.getpixel((TARGET_SIZE[0] // 2, TARGET_SIZE[1] // 2)) == (20, 40, 160)


def test_prepare_person_crops_landscape_photo_to_portrait():
    person = prepare_person(png_bytes(Image.new("RGB", (1600, 900), (200, 180, 170))))
    assert person.size == TARGET_SIZE


def test_bad_bytes_are_rejected_with_a_clear_message():
    with pytest.raises(ImageInputError, match="person is not a readable image"):
        load_image(b"not an image", field="person")
    with pytest.raises(ImageInputError, match="garment is empty"):
        load_image(b"", field="garment")


@pytest.mark.parametrize("value", ["upper", "LOWER", " overall ", "outer"])
def test_cloth_types_are_normalised(value):
    assert validate_cloth_type(value) == value.strip().lower()


def test_unknown_cloth_type_is_rejected():
    with pytest.raises(ImageInputError):
        validate_cloth_type("shoes")


@pytest.mark.parametrize("cloth_type", ["upper", "lower", "overall", "outer"])
def test_mock_engine_is_deterministic_and_changes_the_photo(cloth_type):
    person = Image.new("RGB", TARGET_SIZE, (210, 190, 180))
    garment = prepare_garment(png_bytes(cutout()))
    engine = MockEngine()
    first = engine.run(person, garment, cloth_type, RunOptions())
    second = engine.run(person, garment, cloth_type, RunOptions())
    assert first.size == TARGET_SIZE
    assert first.tobytes() == second.tobytes()
    assert first.tobytes() != person.tobytes()


def test_mock_engine_places_lower_garments_below_upper_ones():
    person = Image.new("RGB", TARGET_SIZE, (255, 255, 255))
    garment = prepare_garment(png_bytes(cutout()))
    engine = MockEngine()

    def painted_rows(image):
        rows = [y for y in range(image.height) if image.getpixel((image.width // 2, y)) != (255, 255, 255)]
        return min(rows), max(rows)

    upper_top, _ = painted_rows(engine.run(person, garment, "upper", RunOptions()))
    lower_top, _ = painted_rows(engine.run(person, garment, "lower", RunOptions()))
    assert lower_top > upper_top


def test_build_engine_picks_mock_and_rejects_unknown():
    assert build_engine("mock").name == "mock"
    with pytest.raises(ValueError):
        build_engine("magic")
