"""Try-on engines: CatVTON on a GPU here, a free hosted model (space_engine.py),
or a mock compositor for development.

The service runs ONE garment per call. Nest chains calls to dress a person in a
whole outfit (bottom, then top or dress, then outer layer), feeding each
result back in as the next person image.
"""

from __future__ import annotations

import os
import sys
import threading
from dataclasses import dataclass
from typing import Protocol

import numpy as np
from PIL import Image, ImageFilter

from imaging import TARGET_SIZE


@dataclass(frozen=True)
class RunOptions:
    steps: int = 50
    guidance: float = 2.5
    seed: int = 42


class TryOnEngine(Protocol):
    name: str
    version: str

    def run(
        self,
        person: Image.Image,
        garment: Image.Image,
        cloth_type: str,
        options: RunOptions,
    ) -> Image.Image: ...

    def describe(self) -> dict: ...


# Where a garment of each type sits on a 768 x 1024 full-body photo, as
# fractions (left, top, right, bottom). Only used by the mock engine.
MOCK_REGIONS = {
    "upper": (0.24, 0.19, 0.76, 0.54),
    "lower": (0.27, 0.49, 0.73, 0.94),
    "overall": (0.22, 0.19, 0.78, 0.92),
    "outer": (0.18, 0.17, 0.82, 0.60),
}


class MockEngine:
    """Pastes the garment over the right body region.

    It looks like a sticker, not a photo. It exists so the app, the Nest job
    pipeline and the caching can be built and demoed without a GPU.
    """

    name = "mock"
    version = "mock-1"

    def run(
        self,
        person: Image.Image,
        garment: Image.Image,
        cloth_type: str,
        options: RunOptions,
    ) -> Image.Image:
        base = person.convert("RGB").resize(TARGET_SIZE)
        width, height = TARGET_SIZE
        left, top, right, bottom = MOCK_REGIONS[cloth_type]
        box = (
            int(left * width),
            int(top * height),
            int(right * width),
            int(bottom * height),
        )
        box_size = (box[2] - box[0], box[3] - box[1])

        piece = garment.convert("RGB")
        piece.thumbnail(box_size, Image.Resampling.LANCZOS)

        # Treat near-white pixels as background so only the garment is pasted.
        pixels = np.asarray(piece, dtype=np.int16)
        is_garment = (255 - pixels).max(axis=2) > 18
        mask = Image.fromarray((is_garment * 255).astype(np.uint8), mode="L")
        mask = mask.filter(ImageFilter.GaussianBlur(1.2))

        offset = (
            box[0] + (box_size[0] - piece.width) // 2,
            box[1] + (box_size[1] - piece.height) // 2,
        )
        result = base.copy()
        result.paste(piece, offset, mask)
        return result

    def describe(self) -> dict:
        return {"engine": self.name, "version": self.version, "device": "cpu"}


# CatVTON's safety checker is a false positive on some normal looks (bare
# arms, tight knits, skin tones). A different seed usually gives a different
# image, so retry a few seeds before telling the user to change the photo.
SAFETY_ATTEMPTS = max(1, int(os.environ.get("TRYON_SAFETY_ATTEMPTS", "3")))


class SafetyBlocked(RuntimeError):
    """Every attempt was flagged by the safety filter."""


def generate_unblocked(
    generate,
    seed: int,
    is_blocked,
    attempts: int = SAFETY_ATTEMPTS,
) -> Image.Image:
    """Return the first result the safety filter lets through.

    `generate(seed)` runs one generation, and `is_blocked(image)` says whether
    the filter replaced it. Raises SafetyBlocked when every seed is blocked.
    """
    for attempt in range(attempts):
        result = generate(seed + attempt)
        if not is_blocked(result):
            return result
    raise SafetyBlocked(
        "the safety filter blocked this result, try another photo or piece"
    )


def is_same_picture(result: Image.Image, path: str) -> bool:
    """Spot the placeholder CatVTON's safety filter returns instead of a look.

    Without this check it would be saved as the user's look and used as the
    person photo for the next garment.
    """
    small = (48, 64)
    with Image.open(path) as picture:
        expected = np.asarray(picture.convert("RGB").resize(small), dtype=np.int16)
    actual = np.asarray(result.convert("RGB").resize(small), dtype=np.int16)
    return float(np.abs(expected - actual).mean()) < 4.0


class CatVTONEngine:
    """CatVTON (https://github.com/Zheng-Chong/CatVTON) loaded once per process.

    Needs the CatVTON repository cloned locally (CATVTON_REPO) for its
    `model` and `utils` packages, plus a CUDA GPU.
    """

    name = "catvton"

    def __init__(self) -> None:
        self.repo = os.environ.get("CATVTON_REPO", "./CatVTON")
        self.base_model = os.environ.get(
            "CATVTON_BASE_MODEL", "booksforcharlie/stable-diffusion-inpainting"
        )
        self.attn_model = os.environ.get("CATVTON_ATTN_MODEL", "zhengchong/CatVTON")
        self.precision = os.environ.get("CATVTON_PRECISION", "bf16")
        self.mask_device = os.environ.get("CATVTON_MASK_DEVICE", "cuda").strip().lower() or "cuda"
        self.version = os.environ.get("TRYON_MODEL_VERSION", "catvton-mix-1")
        self._lock = threading.Lock()
        self._pipeline = None
        self._masker = None
        self._mask_processor = None
        self._torch = None

    def _load(self) -> None:
        if self._pipeline is not None:
            return
        if self.repo not in sys.path:
            sys.path.insert(0, self.repo)

        import torch  # noqa: PLC0415 - heavy imports only on the GPU box
        from diffusers.image_processor import VaeImageProcessor  # noqa: PLC0415
        from huggingface_hub import snapshot_download  # noqa: PLC0415
        from model.cloth_masker import AutoMasker  # type: ignore  # noqa: PLC0415
        from model.pipeline import CatVTONPipeline  # type: ignore  # noqa: PLC0415
        from utils import init_weight_dtype  # type: ignore  # noqa: PLC0415

        if not torch.cuda.is_available():
            raise RuntimeError("CatVTON needs a CUDA GPU. Set TRYON_ENGINE=mock to develop without one.")

        # A local folder (download_models.py) or a Hugging Face model name.
        repo_path = (
            self.attn_model
            if os.path.isdir(self.attn_model)
            else snapshot_download(repo_id=self.attn_model)
        )
        self._pipeline = CatVTONPipeline(
            base_ckpt=self.base_model,
            attn_ckpt=repo_path,
            attn_ckpt_version="mix",
            weight_dtype=init_weight_dtype(self.precision),
            use_tf32=True,
            device="cuda",
        )
        self._mask_processor = VaeImageProcessor(
            vae_scale_factor=8,
            do_normalize=False,
            do_binarize=True,
            do_convert_grayscale=True,
        )
        self._masker = AutoMasker(
            densepose_ckpt=os.path.join(repo_path, "DensePose"),
            schp_ckpt=os.path.join(repo_path, "SCHP"),
            device=self.mask_device,
        )
        self._torch = torch

    def warm_up(self) -> None:
        with self._lock:
            self._load()

    def run(
        self,
        person: Image.Image,
        garment: Image.Image,
        cloth_type: str,
        options: RunOptions,
    ) -> Image.Image:
        # One GPU, one generation at a time.
        with self._lock:
            self._load()
            torch = self._torch
            mask = self._masker(person, cloth_type)["mask"]
            mask = self._mask_processor.blur(mask, blur_factor=9)

            def generate(seed: int) -> Image.Image:
                generator = torch.Generator(device="cuda").manual_seed(seed)
                image = self._pipeline(
                    image=person,
                    condition_image=garment,
                    mask=mask,
                    num_inference_steps=options.steps,
                    guidance_scale=options.guidance,
                    generator=generator,
                )[0]
                return image.convert("RGB")

            return generate_unblocked(generate, options.seed, self._is_blocked)

    def _is_blocked(self, result: Image.Image) -> bool:
        path = os.path.join(self.repo, "resource", "img", "NSFW.jpg")
        return os.path.isfile(path) and is_same_picture(result, path)

    def describe(self) -> dict:
        info = {
            "engine": self.name,
            "version": self.version,
            "loaded": self._pipeline is not None,
        }
        if self._torch is not None and self._torch.cuda.is_available():
            info["device"] = self._torch.cuda.get_device_name(0)
        return info


def build_engine(kind: str | None = None) -> TryOnEngine:
    choice = (kind or os.environ.get("TRYON_ENGINE") or "catvton").strip().lower()
    if choice == "mock":
        return MockEngine()
    if choice == "catvton":
        return CatVTONEngine()
    if choice == "space":
        from space_engine import SpaceEngine  # noqa: PLC0415 - it imports this file

        return SpaceEngine()
    raise ValueError(
        f"Unknown TRYON_ENGINE {choice!r}; use space, catvton or mock."
    )
