"""Image preparation shared by the real CatVTON engine and the mock engine.

Everything here depends only on Pillow and numpy, so it can be tested on a
laptop without a GPU.
"""

from __future__ import annotations

import io

from PIL import Image, ImageOps

# CatVTON is trained at 768 x 1024 (width x height).
TARGET_SIZE = (768, 1024)

CLOTH_TYPES = ("upper", "lower", "overall", "outer")


class ImageInputError(ValueError):
    """Raised when an uploaded image cannot be used."""


def load_image(data: bytes, *, field: str) -> Image.Image:
    """Decode image bytes, respecting EXIF rotation from phone cameras."""
    if not data:
        raise ImageInputError(f"{field} is empty.")
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except Exception as exc:  # Pillow raises several error types
        raise ImageInputError(f"{field} is not a readable image.") from exc
    return ImageOps.exif_transpose(image)


def flatten_on_white(image: Image.Image) -> Image.Image:
    """Closet cutouts are RGBA PNGs. The model expects a garment on white."""
    if image.mode in ("RGBA", "LA") or (
        image.mode == "P" and "transparency" in image.info
    ):
        rgba = image.convert("RGBA")
        background = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        background.alpha_composite(rgba)
        return background.convert("RGB")
    return image.convert("RGB")


def crop_to_content(image: Image.Image, *, pad_ratio: float = 0.06) -> Image.Image:
    """Trim transparent margins around a cutout so the garment fills the frame."""
    if image.mode != "RGBA":
        return image
    bbox = image.getchannel("A").point(lambda value: 255 if value > 8 else 0).getbbox()
    if not bbox:
        return image
    left, top, right, bottom = bbox
    pad_x = int((right - left) * pad_ratio)
    pad_y = int((bottom - top) * pad_ratio)
    return image.crop(
        (
            max(0, left - pad_x),
            max(0, top - pad_y),
            min(image.width, right + pad_x),
            min(image.height, bottom + pad_y),
        )
    )


def resize_and_crop(image: Image.Image, size: tuple[int, int] = TARGET_SIZE) -> Image.Image:
    """Fill the target size, cropping the overflow (used for the person photo)."""
    return ImageOps.fit(image, size, method=Image.Resampling.LANCZOS, centering=(0.5, 0.5))


def resize_and_pad(
    image: Image.Image, size: tuple[int, int] = TARGET_SIZE
) -> Image.Image:
    """Fit inside the target size on a white canvas (used for the garment)."""
    contained = ImageOps.contain(image, size, method=Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", size, (255, 255, 255))
    canvas.paste(
        contained,
        ((size[0] - contained.width) // 2, (size[1] - contained.height) // 2),
    )
    return canvas


def prepare_person(data: bytes) -> Image.Image:
    person = load_image(data, field="person")
    return resize_and_crop(person.convert("RGB"))


def prepare_garment(data: bytes) -> Image.Image:
    garment = load_image(data, field="garment")
    if garment.mode in ("P", "LA"):
        garment = garment.convert("RGBA")
    garment = crop_to_content(garment)
    return resize_and_pad(flatten_on_white(garment))


def validate_cloth_type(value: str) -> str:
    cloth_type = (value or "").strip().lower()
    if cloth_type not in CLOTH_TYPES:
        raise ImageInputError(
            f"cloth_type must be one of {', '.join(CLOTH_TYPES)}; got {value!r}."
        )
    return cloth_type


def to_png_bytes(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()
