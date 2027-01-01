"""Run the try-on worker on Modal (https://modal.com), a pay-per-second GPU host.

    modal deploy modal_app.py                   put it online
    modal run modal_app.py --person me.jpg --garment top.png --kind upper
                                                try one garment, no app needed

Setup, in order, is in README.md under "Run it on Modal".

Two parts:
  web    small CPU server with the same API as app.py. It checks the key and
         answers /health, so status checks and strangers never start the GPU.
  dress  runs CatVTON on a GPU. It starts on the first try-on and stops after
         IDLE_SECONDS without one.
"""

from __future__ import annotations

import os
import time
from pathlib import Path

# CatVTON needs Python 3.10. New Modal accounts use image builder 2026.10, which
# refuses it, so ask for the one before. Modal reads this when it builds.
os.environ.setdefault("MODAL_IMAGE_BUILDER_VERSION", "2025.06")

import modal  # noqa: E402

HERE = Path(__file__).parent
SERVICE_DIR = "/opt/closette"
MODELS_DIR = "/models"
GPU = os.environ.get("TRYON_GPU", "L4")
# Change it to stop Nest reusing results cached from an older model.
MODEL_VERSION = os.environ.get("TRYON_MODEL_VERSION", "catvton-mix-1")
IDLE_SECONDS = 5 * 60
# The longest one garment can take: waking up, loading the model, and up to
# three tries when CatVTON's safety filter flags a result.
STEP_SECONDS = 10 * 60
DETECTRON2 = (
    "git+https://github.com/facebookresearch/detectron2.git"
    "@8b61e102e7708427e039ecd9691bf159f4d34e5d"
)

app = modal.App("closette-tryon")
# Holds TRYON_API_KEY, the same value as TRYON_WORKER_KEY in the Nest .env.
secret = modal.Secret.from_name("closette-tryon")


def with_service_code(image: modal.Image) -> modal.Image:
    for name in ("app.py", "engines.py", "imaging.py"):
        image = image.add_local_file(HERE / name, f"{SERVICE_DIR}/{name}")
    return image


web_image = with_service_code(
    modal.Image.debian_slim(python_version="3.10")
    .pip_install(
        "fastapi==0.116.1",
        "python-multipart==0.0.20",
        "pillow==10.4.0",
        "numpy==1.26.4",
    )
    # app.py builds an engine on import; web() swaps in the GPU one.
    .env(
        {
            "TRYON_ENGINE": "mock",
            "TRYON_WARM_UP": "0",
            "TRYON_GPU": GPU,
            "TRYON_MODEL_VERSION": MODEL_VERSION,
        }
    )
)

gpu_image = with_service_code(
    modal.Image.debian_slim(python_version="3.10")
    .apt_install("git", "build-essential", "libgl1", "libglib2.0-0")
    .pip_install_from_requirements(str(HERE / "requirements-gpu.txt"))
    .run_commands(f"python -m pip install --no-build-isolation --no-deps {DETECTRON2}")
    .add_local_file(
        HERE / "download_models.py", f"{SERVICE_DIR}/download_models.py", copy=True
    )
    .run_commands(f"python {SERVICE_DIR}/download_models.py {MODELS_DIR}")
    .env(
        {
            "TRYON_ENGINE": "catvton",
            "CATVTON_REPO": f"{MODELS_DIR}/CatVTON",
            "CATVTON_BASE_MODEL": f"{MODELS_DIR}/base",
            "CATVTON_ATTN_MODEL": f"{MODELS_DIR}/catvton",
            "HF_HOME": f"{MODELS_DIR}/hf",
            "HF_HUB_OFFLINE": "1",
        }
    )
)


def use_service_code() -> None:
    import sys

    if SERVICE_DIR not in sys.path:
        sys.path.insert(0, SERVICE_DIR)


_engine = None


@app.function(
    image=gpu_image,
    gpu=GPU,
    # Set aside so loading the model never lands on a machine short of memory.
    cpu=2.0,
    memory=8 * 1024,
    timeout=STEP_SECONDS,
    scaledown_window=IDLE_SECONDS,
    # One GPU at most, so a bug or a busy day can't multiply the bill.
    max_containers=1,
)
def dress(
    person_png: bytes,
    garment_png: bytes,
    cloth_type: str,
    steps: int,
    guidance: float,
    seed: int,
) -> dict:
    global _engine
    use_service_code()
    from engines import RunOptions, build_engine
    from imaging import load_image, to_png_bytes

    if _engine is None:
        _engine = build_engine("catvton")
    try:
        result = _engine.run(
            load_image(person_png, field="person").convert("RGB"),
            load_image(garment_png, field="garment").convert("RGB"),
            cloth_type,
            RunOptions(steps=steps, guidance=guidance, seed=seed),
        )
    except RuntimeError as exc:
        # Sent back as text: torch's own error types don't exist in web's image.
        print(f"Try-on failed: {exc!r}")
        return {"error": str(exc)}
    return {"image": to_png_bytes(result)}


class RemoteEngine:
    """The engine app.py uses on Modal: it passes the work to `dress`."""

    name = "catvton"
    version = MODEL_VERSION

    def run(self, person, garment, cloth_type, options):
        from imaging import load_image, to_png_bytes

        answer = dress.remote(
            to_png_bytes(person),
            to_png_bytes(garment),
            cloth_type,
            options.steps,
            options.guidance,
            options.seed,
        )
        if "error" in answer:
            raise RuntimeError(answer["error"])
        return load_image(answer["image"], field="result")

    def describe(self) -> dict:
        info = {"engine": self.name, "version": self.version, "device": GPU}
        try:
            awake = dress.get_current_stats().num_total_runners > 0
        except Exception as exc:  # status only; never fail /health over it
            print(f"Could not read GPU status: {exc!r}")
            awake = False
        # Nest skips a worker that answers "loaded": false, and then nothing
        # would ever wake the GPU. So a sleeping GPU is "asleep" instead.
        info.update({"loaded": True} if awake else {"asleep": True})
        return info


@app.function(image=web_image, secrets=[secret], timeout=15 * 60, max_containers=1)
@modal.concurrent(max_inputs=20)
@modal.asgi_app()
def web():
    use_service_code()
    if not os.environ.get("TRYON_API_KEY", "").strip():
        raise RuntimeError("Set TRYON_API_KEY in the closette-tryon secret first.")
    import app as worker  # tryon/app.py, not the Modal app above

    worker.engine = RemoteEngine()
    return worker.app


@app.local_entrypoint()
def main(
    person: str,
    garment: str,
    kind: str = "upper",
    out: str = "result.png",
    steps: int = 50,
):
    from imaging import prepare_garment, prepare_person, to_png_bytes, validate_cloth_type

    cloth_type = validate_cloth_type(kind)
    person_png = to_png_bytes(prepare_person(Path(person).read_bytes()))
    garment_png = to_png_bytes(prepare_garment(Path(garment).read_bytes()))
    print("Starting the GPU. The first run can take several minutes.")
    started = time.perf_counter()
    answer = dress.remote(person_png, garment_png, cloth_type, steps, 2.5, 42)
    if "error" in answer:
        raise SystemExit(f"Try-on failed: {answer['error']}")
    Path(out).write_bytes(answer["image"])
    print(f"Saved {out} after {time.perf_counter() - started:.0f} s")
