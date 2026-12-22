"""Free try-ons on Hugging Face's shared GPUs (ZeroGPU). No card, no GPU here.

Each garment is sent to a public try-on Space, which runs the model and sends
the dressed photo back. A free Hugging Face account gets a few minutes of GPU
time a day; HF_TOKEN says whose time to use.
"""

from __future__ import annotations

import concurrent.futures
import inspect
import os
import tempfile
from pathlib import Path

from PIL import Image

from engines import RunOptions, is_same_picture

CATVTON_SPACE = "multimodalart/CatVTON-zerogpu"
LEFFA_SPACE = "franciszzj/Leffa"
# Shorter than Nest's 420 s limit, so Nest gets our message and not a timeout.
TIMEOUT_SECONDS = 390


def catvton_request(person, garment, blank_mask, cloth_type, options: RunOptions):
    # An empty mask makes the Space find the clothing area by itself.
    # It has no "outer" choice; "upper" covers the same area.
    kind = {"outer": "upper"}.get(cloth_type, cloth_type)
    return {
        "person_image": {
            "background": person,
            "layers": [blank_mask],
            "composite": None,
        },
        "cloth_image": garment,
        "cloth_type": kind,
        "num_inference_steps": options.steps,
        "guidance_scale": options.guidance,
        "seed": options.seed,
        "show_type": "result only",
        "api_name": "/submit_function",
    }


def leffa_request(person, garment, _blank_mask, cloth_type, options: RunOptions):
    kind = {"lower": "lower_body", "overall": "dresses"}.get(cloth_type, "upper_body")
    return {
        "src_image_path": person,
        "ref_image_path": garment,
        "ref_acceleration": False,
        "step": options.steps,
        "scale": options.guidance,
        "seed": options.seed,
        # VITON-HD was trained on tops only.
        "vt_model_type": "viton_hd" if kind == "upper_body" else "dress_code",
        "vt_garment_type": kind,
        "vt_repaint": False,
        "api_name": "/leffa_predict_vt",
    }


class SpaceEngine:
    name = "space"

    def __init__(self) -> None:
        self.space = os.environ.get("TRYON_SPACE", "").strip() or CATVTON_SPACE
        self.token = os.environ.get("HF_TOKEN", "").strip() or None
        self.version = os.environ.get("TRYON_MODEL_VERSION", "").strip() or (
            f"{self.space.replace('/', '-').lower()}-1"
        )
        # Your own copy of a Space keeps its name, so go by the name.
        self._request = (
            leffa_request if "leffa" in self.space.lower() else catvton_request
        )
        self._client = None
        self._placeholder: str | None = None
        if not self.token:
            print("HF_TOKEN is not set: try-ons will soon hit the guest limit.")

    def _connect(self):
        if self._client is None:
            from gradio_client import Client

            # The setting was renamed from hf_token to token between versions.
            names = inspect.signature(Client.__init__).parameters
            token_name = "token" if "token" in names else "hf_token"
            self._client = Client(
                self.space, verbose=False, **{token_name: self.token}
            )
        return self._client

    def run(
        self,
        person: Image.Image,
        garment: Image.Image,
        cloth_type: str,
        options: RunOptions,
    ) -> Image.Image:
        from gradio_client import handle_file

        with tempfile.TemporaryDirectory(prefix="closette-tryon-") as folder:
            paths = {
                name: str(Path(folder, name))
                for name in ("person.jpg", "garment.jpg", "mask.png")
            }
            # JPEG keeps uploads small on a slow connection.
            person.convert("RGB").save(paths["person.jpg"], quality=93)
            garment.convert("RGB").save(paths["garment.jpg"], quality=93)
            Image.new("RGB", person.size).save(paths["mask.png"])

            job = None
            try:
                request = self._request(
                    handle_file(paths["person.jpg"]),
                    handle_file(paths["garment.jpg"]),
                    handle_file(paths["mask.png"]),
                    cloth_type,
                    options,
                )
                job = self._connect().submit(**request)
                answer = job.result(timeout=TIMEOUT_SECONDS)
                result = self._open(answer)
            except Exception as exc:
                if job is not None:
                    job.cancel()
                self._client = None  # Reconnect next time.
                print(f"{self.space} failed: {exc!r}")
                raise RuntimeError(explain(exc)) from exc

        result = result.resize(person.size) if result.size != person.size else result
        if self._is_blocked(result):
            raise RuntimeError(
                "the safety filter blocked this result, try another photo or piece"
            )
        return result

    @staticmethod
    def _open(answer) -> Image.Image:
        # Leffa returns (result, mask, body map); CatVTON returns the result.
        if isinstance(answer, (list, tuple)):
            answer = answer[0]
        if isinstance(answer, dict):
            answer = answer.get("path")
        with Image.open(answer) as image:
            return image.convert("RGB")

    def _is_blocked(self, result: Image.Image) -> bool:
        if self._request is not catvton_request:
            return False
        if self._placeholder is None:
            try:
                from huggingface_hub import hf_hub_download

                self._placeholder = hf_hub_download(
                    self.space,
                    "resource/img/NSFW.jpg",
                    repo_type="space",
                    token=self.token,
                )
            except Exception as exc:  # A missing check must not lose the look.
                print(f"Could not load the safety placeholder: {exc!r}")
                return False
        return is_same_picture(result, self._placeholder)

    def describe(self) -> dict:
        return {
            "engine": self.name,
            "version": self.version,
            "device": f"Hugging Face: {self.space}",
            "token": self.token is not None,
        }


def explain(exc: Exception) -> str:
    """Turn a Space error into a sentence the app can show."""
    text = f"{getattr(exc, 'title', '')} {exc}".lower()
    if "quota" in text or "runs limit" in text or "toomanyrequests" in repr(exc).lower():
        return "today's free try-ons are used up, try again tomorrow"
    if "401" in text or "invalid user token" in text:
        return "the Hugging Face token is wrong or expired"
    if isinstance(exc, (TimeoutError, concurrent.futures.TimeoutError)):
        return "the free try-on service is busy, try again in a few minutes"
    return "the free try-on service did not answer, try again in a few minutes"
