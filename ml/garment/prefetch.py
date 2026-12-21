"""Download model weights into weights/.

FashionCLIP and SegFormer are already in git (LFS); run without flags only to
replace them. BiRefNet, used for clean closet cutouts, is NOT in git:

    python prefetch.py --birefnet            # BiRefNet_lite (default, CPU-friendly)
    python prefetch.py --birefnet --full     # full BiRefNet, for a GPU machine
"""

from __future__ import annotations

import argparse
import os

os.environ["HF_HUB_DISABLE_XET"] = "1"

from huggingface_hub import snapshot_download

from paths import FASHIONCLIP_DIR, SEGFORMER_DIR

SKIP = [
    "*.h5",
    "*.msgpack",
    "*.ot",
    "flax_model*",
    "tf_model*",
    "rust_model*",
    "onnx/*",
    "pytorch_model.bin",
]


def fetch_birefnet(full: bool) -> None:
    from quality.matting import VARIANTS

    repo_id, folder = VARIANTS["full" if full else "lite"]
    snapshot_download(repo_id, local_dir=folder, ignore_patterns=SKIP)
    print(f"saved {folder}")
    if full:
        print("Set CLOSETTE_BIREFNET=full in the Nest .env to use it.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--birefnet", action="store_true", help="download BiRefNet for cutouts")
    parser.add_argument("--full", action="store_true", help="with --birefnet: the full model instead of lite")
    args = parser.parse_args()
    if args.birefnet:
        fetch_birefnet(args.full)
        return

    snapshot_download(
        "patrickjohncyh/fashion-clip",
        local_dir=FASHIONCLIP_DIR,
        ignore_patterns=SKIP,
    )
    snapshot_download(
        "mattmdjaga/segformer_b2_clothes",
        local_dir=SEGFORMER_DIR,
        ignore_patterns=SKIP,
    )
    print(f"saved {FASHIONCLIP_DIR}")
    print(f"saved {SEGFORMER_DIR}")


if __name__ == "__main__":
    main()
