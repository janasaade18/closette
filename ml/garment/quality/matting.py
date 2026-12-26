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

from inference.device import LOADING, place, running_on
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
        with LOADING:
            if self._model is None:
                self._load()

    def _load(self) -> None:
        import torch
        from transformers import AutoModelForImageSegmentation

        if not self.available:
            raise FileNotFoundError(
                f"BiRefNet weights are missing in {self.folder}. Run: python prefetch.py --birefnet"
            )
        torch.set_float32_matmul_precision("high")
        model = AutoModelForImageSegmentation.from_pretrained(
            str(self.folder), trust_remote_code=True, local_files_only=True
        )
        model = model.to(torch.device("cpu"), dtype=torch.float32).eval()
        picture = Image.new("RGB", (512, 512), (205, 200, 195))
        picture.paste((40, 60, 120), (130, 100, 380, 440))
        self._torch = torch
        self._model, self._device, self._dtype = place(
            self.model_name,
            model,
            lambda candidate, device, dtype: self._run(candidate, device, dtype, picture),
            half_on_cuda=True,
        )

    def _run(self, model, device, dtype, rgb: Image.Image) -> np.ndarray:
        resized = np.asarray(rgb.resize(INPUT_SIZE, Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
        normalised = (resized - np.array(MEAN, dtype=np.float32)) / np.array(STD, dtype=np.float32)
        tensor = self._torch.from_numpy(normalised.transpose(2, 0, 1)).unsqueeze(0)
        with running_on(device), self._torch.no_grad():
            return model(tensor.to(device, dtype=dtype))[-1].sigmoid().float().cpu()[0, 0].numpy()

    def predict(self, image: Image.Image) -> np.ndarray:
        """Alpha in 0..1 at the image's own size."""
        self._ensure()
        rgb = image.convert("RGB")
        prediction = self._run(self._model, self._device, self._dtype, rgb)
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
