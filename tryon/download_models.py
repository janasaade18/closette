"""Download CatVTON's code and weights into one folder.

    python download_models.py /models

Afterwards the worker runs without contacting Hugging Face:
    CATVTON_REPO=/models/CatVTON
    CATVTON_BASE_MODEL=/models/base
    CATVTON_ATTN_MODEL=/models/catvton
    HF_HOME=/models/hf
    HF_HUB_OFFLINE=1
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

# The code comes from the authors' Hugging Face Space, which bundles DensePose.
# Revisions are fixed so a rebuild next month gives the same model.
CODE = ("zhengchong/CatVTON", "24a6952918a8c6168b89ae32ad61e7e447e3987b")
WEIGHTS = ("zhengchong/CatVTON", "2969fcf85fe62f2036605716f0b56f0b81d01d79")
BASE = (
    "booksforcharlie/stable-diffusion-inpainting",
    "d260cf3646fe94c6d5d70820b77512f836d7cce2",
)
# CatVTON's pipeline loads this one by name, so it must sit in the HF cache.
VAE = "stabilityai/sd-vae-ft-mse"


def main(target: Path) -> None:
    os.environ["HF_HOME"] = str(target / "hf")
    # Imported after HF_HOME is set: the library reads it once, on import.
    from huggingface_hub import snapshot_download

    snapshot_download(
        repo_id=CODE[0],
        repo_type="space",
        revision=CODE[1],
        local_dir=target / "CatVTON",
        allow_patterns=["*.py", "resource/img/*"],
    )
    snapshot_download(
        repo_id=WEIGHTS[0],
        revision=WEIGHTS[1],
        local_dir=target / "catvton",
        allow_patterns=["DensePose/*", "SCHP/*", "mix-48k-1024/*"],
    )
    snapshot_download(
        repo_id=BASE[0],
        revision=BASE[1],
        local_dir=target / "base",
        allow_patterns=[
            "model_index.json",
            "scheduler/*",
            "unet/*",
            "feature_extractor/*",
            "safety_checker/*",
        ],
    )
    snapshot_download(
        repo_id=VAE,
        allow_patterns=["config.json", "diffusion_pytorch_model.safetensors"],
    )

    expected = [
        "CatVTON/model/pipeline.py",
        "CatVTON/densepose/__init__.py",
        "catvton/DensePose/model_final_162be9.pkl",
        "catvton/SCHP/exp-schp-201908301523-atr.pth",
        "catvton/SCHP/exp-schp-201908261155-lip.pth",
        "catvton/mix-48k-1024/attention/model.safetensors",
        "base/unet/diffusion_pytorch_model.bin",
    ]
    missing = [name for name in expected if not (target / name).is_file()]
    if missing:
        raise SystemExit(f"Download incomplete, missing: {', '.join(missing)}")
    print(f"CatVTON is ready in {target}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python download_models.py <folder>")
    main(Path(sys.argv[1]).resolve())
