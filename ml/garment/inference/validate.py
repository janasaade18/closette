from __future__ import annotations

import io

from PIL import Image, ImageOps, UnidentifiedImageError

MAX_IMAGE_BYTES = 12 * 1024 * 1024
MIN_SIDE = 32
# Closet photos. The cutout is made at this size and saved at 1280, and every
# model looks at 1024 or less.
PHOTO_MAX_SIDE = 2048
ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP"}


class InvalidImage(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def load_image(
    data: bytes, *, max_bytes: int = MAX_IMAGE_BYTES, max_side: int | None = None
) -> Image.Image:
    """`max_side` shrinks a bigger photo, so later steps don't work on 12 million pixels."""
    if not data:
        raise InvalidImage("empty", "The upload is empty.")
    if len(data) > max_bytes:
        raise InvalidImage("too_large", "The image is larger than 12 MB.")
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except (UnidentifiedImageError, OSError) as exc:
        raise InvalidImage("corrupt", "The file is not a readable image.") from exc
    if image.format not in ALLOWED_FORMATS:
        raise InvalidImage(
            "unsupported_format",
            "Use a JPEG, PNG, or WebP photograph.",
        )
    # Phones store photos sideways plus a "rotate me" tag. Apply it, or every
    # box, mask and cutout comes out rotated against what the user sees.
    rgb = ImageOps.exif_transpose(image).convert("RGB")
    if min(rgb.size) < MIN_SIDE:
        raise InvalidImage("too_small", "The image is smaller than 32 pixels on one side.")
    if max_side and max(rgb.size) > max_side:
        rgb.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    return rgb
