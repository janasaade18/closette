"""BiRefNet background removal: a precise alpha matte for the cutout.

BiRefNet (https://github.com/ZhengPeng7/BiRefNet, MIT) is built for
high-resolution dichotomous segmentation, which is what a clean product cutout
needs. The weights are downloaded once by `python prefetch.py --birefnet` into
weights/birefnet-<variant>/ and loaded from there, never from the network at
request time.

If the weights are missing or only half there, they are downloaded in the
background (about 180 MB) and nobody waits for them: until BiRefNet is ready,
cutouts use SegFormer's outline. CLOSETTE_BIREFNET_AUTO_DOWNLOAD=0 turns the
download off, for example on an offline machine.

`python check_cutout.py` and /health say whether BiRefNet runs, and if not, why.

CLOSETTE_BIREFNET picks the variant:
  lite  BiRefNet_lite, 44M parameters, fine on a laptop CPU (default)
  full  BiRefNet (Swin-L), best edges, wants a GPU
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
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
TRY_AGAIN = 10 * 60  # seconds after a failed download or load


def variant() -> str:
    choice = os.environ.get("CLOSETTE_BIREFNET", "lite").strip().lower()
    return choice if choice in VARIANTS else "lite"


def weights_dir(name: str | None = None) -> Path:
    return VARIANTS[name or variant()][1]


class BiRefNetMatter:
    """Loads lazily. Ask `ready()` first: it never waits for the network."""

    def __init__(self, name: str | None = None) -> None:
        self.name = name or variant()
        self.folder = weights_dir(self.name)
        self.problem: str | None = None  # why it can't be used right now
        self._failed_at: float | None = None
        self._download: threading.Thread | None = None
        self._model = None
        self._torch = None
        self._device = None
        self._dtype = None

    @property
    def available(self) -> bool:
        """All the files are there.

        config.json arrives first, so on its own it only means that a download
        started. On a slow connection it can stop there.
        """
        if not (self.folder / "config.json").is_file():
            return False
        index = self.folder / "model.safetensors.index.json"
        if index.is_file():
            try:
                parts = set(json.loads(index.read_text(encoding="utf-8"))["weight_map"].values())
            except (OSError, ValueError, KeyError):
                return False
        else:
            parts = {"model.safetensors"}
        return (self.folder / "birefnet.py").is_file() and all((self.folder / part).is_file() for part in parts)

    def ready(self) -> bool:
        """True when a photo can be cut now. Otherwise starts what is missing."""
        if self._model is not None:
            return True
        if self._failed_at is not None and time.monotonic() - self._failed_at < TRY_AGAIN:
            return False
        if self.available:
            try:
                self._ensure()
            except Exception as error:  # noqa: BLE001 - SegFormer's outline takes over
                self._fail(f"BiRefNet is downloaded but does not start: {explain(error)}")
                return False
            self.problem = None
            return True
        self.start_download()
        return False

    def status(self) -> dict:
        """For /health and check_cutout.py."""
        if self._model is not None:
            return {"cutout": self.model_name, "problem": None}
        return {"cutout": "segformer-outline", "problem": self.problem or "BiRefNet has not started yet."}

    def start_download(self) -> None:
        if os.environ.get("CLOSETTE_BIREFNET_AUTO_DOWNLOAD", "1").strip() == "0":
            self._fail("BiRefNet is not downloaded. Run: python prefetch.py --birefnet")
            return
        with LOADING:
            if self._download is not None and self._download.is_alive():
                return
            self.problem = "BiRefNet is still downloading (about 180 MB)."
            self._download = threading.Thread(target=self.try_download, name="birefnet-download", daemon=True)
            self._download.start()

    def try_download(self) -> bool:
        """Fetch what is missing and wait for it. An interrupted download goes on where it stopped."""
        if self.available:
            return True
        repo_id = VARIANTS[self.name][0]
        try:
            from huggingface_hub import snapshot_download

            log(f"Downloading {repo_id} into {self.folder} (once, about 180 MB)...")
            snapshot_download(repo_id, local_dir=self.folder, ignore_patterns=["*.md", ".gitattributes"])
        except Exception as error:  # noqa: BLE001 - no network must not break saving
            self._fail(f"BiRefNet could not be downloaded: {explain(error)}")
            return False
        if not self.available:
            self._fail(f"The BiRefNet download in {self.folder} is not complete.")
            return False
        self.problem = None
        log("BiRefNet is downloaded.")
        return True

    def _fail(self, problem: str) -> None:
        self.problem = problem
        self._failed_at = time.monotonic()
        log(f"WARNING: {problem} Cutouts use SegFormer's outline until this is fixed.")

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

        if not self.available:
            raise FileNotFoundError(
                f"BiRefNet weights are missing in {self.folder}. Run: python prefetch.py --birefnet"
            )
        torch.set_float32_matmul_precision("high")
        model = _open_model(self.folder)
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

    def warm_up(self) -> None:
        """Load it before the first photo needs it."""
        if self.ready():
            log(f"Cutouts use {self.model_name}.")

    def predict(self, image: Image.Image) -> np.ndarray:
        """Alpha in 0..1 at the image's own size."""
        self._ensure()
        rgb = image.convert("RGB")
        prediction = self._run(self._model, self._device, self._dtype, rgb)
        matte = Image.fromarray((prediction * 255).astype(np.uint8)).resize(rgb.size, Image.Resampling.BILINEAR)
        return np.asarray(matte, dtype=np.float32) / 255.0


def _open_model(folder: Path):
    """BiRefNet from its folder, whatever the transformers version.

    BiRefNet's model code is its own, and transformers 5 builds models in a way
    that older copies of that code can't handle ("Tensor.item() cannot be called
    on meta tensors", "no attribute all_tied_weights_keys"). Then the model is
    built directly and the weights are put in by hand, which works in both.
    """
    from transformers import AutoModelForImageSegmentation

    try:
        return AutoModelForImageSegmentation.from_pretrained(str(folder), trust_remote_code=True, local_files_only=True)
    except ImportError:
        raise  # A missing package: the other way needs it too.
    except Exception as error:  # noqa: BLE001
        log(f"transformers could not open BiRefNet ({explain(error)}); opening it directly.")
    from safetensors.torch import load_file
    from transformers.dynamic_module_utils import get_class_from_dynamic_module

    config = json.loads((folder / "config.json").read_text(encoding="utf-8"))
    reference = config.get("auto_map", {}).get("AutoModelForImageSegmentation", "birefnet.BiRefNet")
    model_class = get_class_from_dynamic_module(reference, str(folder), local_files_only=True)
    model = model_class(bb_pretrained=False)
    result = model.load_state_dict(load_file(str(folder / "model.safetensors")), strict=False)
    missing = [key for key in result.missing_keys if not key.endswith("num_batches_tracked")]
    if missing:
        raise RuntimeError(f"{len(missing)} BiRefNet weights are missing, for example {missing[0]}")
    return model


def explain(error: BaseException) -> str:
    """One line that says what to do, where that is known."""
    text = " ".join(str(error).split())[:300] or type(error).__name__
    if isinstance(error, ImportError):
        return f"{text}. Run: pip install -r requirements.txt"
    if isinstance(error, MemoryError) or "not enough memory" in text or "out of memory" in text.lower():
        return "this computer ran out of memory. Close other programs and restart the service"
    return text


_shared: BiRefNetMatter | None = None


def shared_matter() -> BiRefNetMatter:
    global _shared
    if _shared is None:
        _shared = BiRefNetMatter()
    return _shared


def log(message: str) -> None:
    # stdout carries the JSON result for Nest, so diagnostics go to stderr.
    print(message, file=sys.stderr)
