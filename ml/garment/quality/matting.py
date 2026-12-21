"""BiRefNet background removal: a precise alpha matte for the cutout.

BiRefNet (https://github.com/ZhengPeng7/BiRefNet, MIT) is built for
high-resolution dichotomous segmentation, which is what a clean product cutout
needs. The weights are downloaded once by `python prefetch.py --birefnet` into
weights/birefnet-<variant>/ and loaded from there, never from the network at
request time.

If the weights are missing, the first cutout downloads them (set
CLOSETTE_BIREFNET_AUTO_DOWNLOAD=0 to turn that off, for example on an offline
machine).

CLOSETTE_BIREFNET picks the variant:
  lite  BiRefNet_lite, 44M parameters, fine on a laptop CPU (default)
  full  BiRefNet (Swin-L), best edges, wants a GPU
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image

from paths import WEIGHTS

VARIANTS = {
    "lite": ("ZhengPeng7/BiRefNet_lite", WEIGHTS / "birefnet-lite"),
    "full": ("ZhengPeng7/BiRefNet", WEIGHTS / "birefnet"),
}
INPUT_SIZE = (1024, 1024)
MEAN = (0.485, 0.456, 0.406)
STD = (0.229, 0.224, 0.225)


def variant() -> str:
    choice = os.environ.get("CLOSETTE_BIREFNET", "lite").strip().lower()
    return choice if choice in VARIANTS else "lite"


def weights_dir(name: str | None = None) -> Path:
    return VARIANTS[name or variant()][1]


class BiRefNetMatter:
    """Loads lazily; `available` is False when the weights were never downloaded."""

    def __init__(self, name: str | None = None) -> None:
        self.name = name or variant()
        self.folder = weights_dir(self.name)
        self._model = None
        self._torch = None
        self._device = None
        self._dtype = None

    @property
    def available(self) -> bool:
        return (self.folder / "config.json").is_file()

    def try_download(self) -> bool:
        """Fetch the weights once if they are missing. Returns True when they are ready."""
        if self.available:
            return True
        if os.environ.get("CLOSETTE_BIREFNET_AUTO_DOWNLOAD", "1").strip() == "0":
            return False
        repo_id = VARIANTS[self.name][0]
        try:
            from huggingface_hub import snapshot_download

            log(f"Downloading {repo_id} into {self.folder} (first cutout only, this takes a minute)...")
            snapshot_download(repo_id, local_dir=self.folder, ignore_patterns=["*.md", ".gitattributes"])
        except Exception as error:  # noqa: BLE001 - no network must not break saving
            log(f"Could not download BiRefNet ({repo_id}): {error}")
            return False
        return self.available

    @property
    def model_name(self) -> str:
        return f"birefnet-{self.name}"

    def _ensure(self) -> None:
        if self._model is not None:
            return
        import torch
        from transformers import AutoModelForImageSegmentation

        if not self.available:
            raise FileNotFoundError(
                f"BiRefNet weights are missing in {self.folder}. Run: python prefetch.py --birefnet"
            )
        torch.set_float32_matmul_precision("high")
        self._device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self._dtype = torch.float16 if self._device.type == "cuda" else torch.float32
        model = AutoModelForImageSegmentation.from_pretrained(
            str(self.folder), trust_remote_code=True, local_files_only=True
        )
        self._model = model.to(self._device, dtype=self._dtype).eval()
        self._torch = torch

    def predict(self, image: Image.Image) -> np.ndarray:
        """Alpha in 0..1 at the image's own size."""
        self._ensure()
        torch = self._torch
        rgb = image.convert("RGB")
        resized = np.asarray(rgb.resize(INPUT_SIZE, Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
        normalised = (resized - np.array(MEAN, dtype=np.float32)) / np.array(STD, dtype=np.float32)
        tensor = torch.from_numpy(normalised.transpose(2, 0, 1)).unsqueeze(0)
        tensor = tensor.to(self._device, dtype=self._dtype)
        with torch.no_grad():
            prediction = self._model(tensor)[-1].sigmoid().float().cpu()[0, 0].numpy()
        matte = Image.fromarray((prediction * 255).astype(np.uint8)).resize(rgb.size, Image.Resampling.BILINEAR)
        return np.asarray(matte, dtype=np.float32) / 255.0


_shared: BiRefNetMatter | None = None


def shared_matter() -> BiRefNetMatter:
    global _shared
    if _shared is None:
        _shared = BiRefNetMatter()
    return _shared


def log(message: str) -> None:
    # stdout carries the JSON result for Nest, so diagnostics go to stderr.
    print(message, file=sys.stderr)
