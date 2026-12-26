"""Where each model runs: the graphics chip when it is faster, else the processor.

Before this, only NVIDIA cards were looked for, so a Mac always used its
processor. An old or small NVIDIA card has the other problem: it is found, but
it can fail or be slower than the processor. So the first start tries each
model on what the computer has, compares the answers, and keeps the fastest
that gives the same answer. The choice is remembered in weights/devices.json.

CLOSETTE_DEVICE=cpu, cuda or mps skips the test and uses that one.
"""

from __future__ import annotations

import contextlib
import copy
import json
import logging
import os
import platform
import threading
import time
from collections.abc import Callable

import numpy as np

from paths import WEIGHTS

# Lets the few steps an Apple chip can't do run on the processor instead of
# failing. Has to be set before torch is imported.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

logger = logging.getLogger("closette.garment")
CHOICES_FILE = WEIGHTS / "devices.json"
SAME_ANSWER = 0.99

# Two threads must not load the same model at once.
LOADING = threading.RLock()
_APPLE = threading.RLock()
_chosen: dict[str, str] = {}


def running_on(device):
    """Hold this while a model runs. Apple's chip can't take two threads at once."""
    return _APPLE if getattr(device, "type", str(device)) == "mps" else contextlib.nullcontext()


def chosen() -> dict[str, str]:
    """Model name -> device, for /health and speed_check.py."""
    return dict(_chosen)


def place(name: str, model, run: Callable, *, half_on_cuda: bool = False):
    """(model, device, dtype) for a model that was just loaded on the processor.

    `run(model, device, dtype)` does one typical pass and returns a numpy array.
    """
    import torch

    cpu = (model, torch.device("cpu"), torch.float32)
    options = _accelerators(torch)
    forced = os.environ.get("CLOSETTE_DEVICE", "").strip().lower()
    if forced:
        options = [option for option in options if option == forced]
    if not options:
        _chosen[name] = "cpu"
        return cpu

    key = f"{name} | torch {torch.__version__} | {_hardware(torch)}"
    remembered = None if forced else _read().get(key)
    if remembered == "cpu":
        _chosen[name] = "cpu"
        return cpu
    if remembered in options:
        options = [remembered]

    baseline, best_seconds, best = None, float("inf"), None
    if not forced and not remembered:
        started = time.perf_counter()
        baseline = run(*cpu)
        best_seconds, best = time.perf_counter() - started, cpu
    for option in options:
        try:
            dtype = torch.float16 if half_on_cuda and option == "cuda" else torch.float32
            device = torch.device(option)
            with running_on(device):
                # A copy, so a failure leaves the processor's model as it was.
                moved = copy.deepcopy(model).to(device, dtype=dtype).eval()
                answer = run(moved, device, dtype)  # The first pass is always slow.
                started = time.perf_counter()
                run(moved, device, dtype)
                seconds = time.perf_counter() - started
        except Exception as error:  # noqa: BLE001 - the processor always works
            logger.warning("%s does not run on %s: %s", name, option, str(error)[:200])
            continue
        if not np.isfinite(answer).all() or (baseline is not None and not _alike(baseline, answer)):
            logger.warning("%s gives a different answer on %s, so it is not used", name, option)
            continue
        if seconds < best_seconds:
            best_seconds, best = seconds, (moved, device, dtype)
    best = best or cpu
    _chosen[name] = best[1].type
    logger.info("%s runs on %s", name, best[1].type)
    if not forced:
        _remember(key, best[1].type)
    return best


def _accelerators(torch) -> list[str]:
    found = ["cuda"] if torch.cuda.is_available() else []
    mps = getattr(torch.backends, "mps", None)
    if mps is not None and mps.is_available():
        found.append("mps")
    return found


def _hardware(torch) -> str:
    if torch.cuda.is_available():
        try:
            return torch.cuda.get_device_name(0)
        except Exception:  # noqa: BLE001 - only used as a label
            return "cuda"
    return platform.machine()


def _alike(first: np.ndarray, second: np.ndarray) -> bool:
    a, b = first.astype(np.float64).ravel(), second.astype(np.float64).ravel()
    if a.shape != b.shape:
        return False
    size = float(np.linalg.norm(a) * np.linalg.norm(b))
    if size == 0:
        return bool(np.allclose(a, b, atol=1e-3))
    return float(a @ b) / size >= SAME_ANSWER


def _read() -> dict:
    try:
        saved = json.loads(CHOICES_FILE.read_text(encoding="utf-8"))
        return saved if isinstance(saved, dict) else {}
    except (OSError, ValueError):
        return {}


def _remember(key: str, device: str) -> None:
    try:
        CHOICES_FILE.write_text(json.dumps({**_read(), key: device}, indent=2), encoding="utf-8")
    except OSError:
        logger.warning("could not save %s", CHOICES_FILE)
