"""Subcategory scores.

Default backend is FashionCLIP zero-shot over the Closette prompts. A
MobileNetV3-Large checkpoint is used only when it covers every taxonomy id.
The FashionCLIP model card says the weights were released for research and
should be checked against this product before they are treated as final.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

from inference.device import LOADING, running_on
from paths import CLASSIFIER_WEIGHTS
from taxonomy import class_names, load_taxonomy, prompts

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

FASHIONCLIP_ID = "patrickjohncyh/fashion-clip"
IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)


@dataclass
class Scores:
    by_label: dict[str, float]
    embedding: list[float] | None
    model_name: str
    model_id: str
    # Set when the photo looks more like something Closette doesn't keep, such
    # as a ring, than like any label. Those things never become a label.
    not_supported: str | None = None
    # How much the photo looks like an everyday thing (a screen, food, a pet)
    # and not like any garment, 0..1. `by_label` can't say this: its scores only
    # compare garments with each other, so a packet of biscuits is "74% sandals".
    not_clothing: float = 0.0


class ZeroShotClassifier:
    def __init__(self, taxonomy: dict | None = None, model_id: str = FASHIONCLIP_ID) -> None:
        self.taxonomy = taxonomy or load_taxonomy()
        self.model_id = model_id
        self.name = "fashion-clip"
        self._model = None
        self._processor = None
        self._device = None
        self._texts = None
        self._prompt_rows = prompts(self.taxonomy)
        self._other_rows = list(self.taxonomy.get("not_supported", {}).items())
        self._thing_rows = [
            (group, prompt)
            for group, found in self.taxonomy.get("not_clothing", {}).items()
            for prompt in found
        ]

    def predict(self, image: Image.Image) -> Scores:
        self._ensure()
        import torch

        from inference.fashionclip import image_vectors

        ids = [row[0] for row in self._prompt_rows]
        vector = image_vectors(self._model, self._processor, self._device, [image])
        with running_on(self._device), torch.no_grad():
            logits = (vector @ self._texts.T * self._model.logit_scale.exp())[0].detach().cpu()
        embedding = vector[0].detach().cpu().numpy()
        # The labels' scores are the same as without the extra prompts.
        probabilities = logits[: len(ids)].softmax(dim=-1)
        others = len(ids) + len(self._other_rows)
        best = int(logits[:others].argmax())
        not_clothing = 0.0
        if self._thing_rows:
            with_things = torch.cat([logits[: len(ids)], logits[others:]]).softmax(dim=-1)
            not_clothing = float(with_things[len(ids) :].sum())
        not_supported = self._other_rows[best - len(ids)][0] if best >= len(ids) else None
        scores = {ids[index]: float(probabilities[index]) for index in range(len(ids))}
        return Scores(scores, _unit(embedding), self.name, self.model_id, not_supported, not_clothing)

    def _ensure(self) -> None:
        if self._texts is not None:
            return
        from inference.fashionclip import shared, text_vectors

        with LOADING:
            if self._texts is not None:
                return
            self._model, self._processor, self._device = shared()
            # The descriptions never change, so they are read once and not again
            # for every photo.
            texts = [row[1] for row in (*self._prompt_rows, *self._other_rows, *self._thing_rows)]
            self._texts = text_vectors(self._model, self._processor, self._device, texts)


class MobileNetClassifier:
    def __init__(self, path: Path = CLASSIFIER_WEIGHTS) -> None:
        self.path = path
        self.name = "mobilenet_v3_large"
        self.model_id = str(path)
        self._model = None
        self._names: list[str] = []
        self._device = None

    def predict(self, image: Image.Image) -> Scores:
        self._ensure()
        import torch
        from torchvision import transforms

        transform = transforms.Compose(
            [
                transforms.Resize(256),
                transforms.CenterCrop(224),
                transforms.ToTensor(),
                transforms.Normalize(IMAGENET_MEAN, IMAGENET_STD),
            ]
        )
        batch = transform(image).unsqueeze(0).to(self._device)
        with torch.no_grad():
            probabilities = torch.softmax(self._model(batch), dim=1)[0].cpu()
        scores = {
            self._names[index]: float(probabilities[index]) for index in range(len(self._names))
        }
        return Scores(scores, None, self.name, self.model_id)

    def _ensure(self) -> None:
        if self._model is not None:
            return
        import torch
        from torchvision import models

        self._device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        checkpoint = torch.load(self.path, map_location=self._device, weights_only=False)
        self._names = list(checkpoint["class_names"])
        backbone = checkpoint.get("backbone", "mobilenet_v3_large")
        if backbone != "mobilenet_v3_large":
            raise RuntimeError(f"Unsupported checkpoint backbone {backbone}")
        model = models.mobilenet_v3_large(weights=None)
        model.classifier[3] = torch.nn.Linear(model.classifier[3].in_features, len(self._names))
        model.load_state_dict(checkpoint["model"])
        model.to(self._device)
        model.eval()
        self._model = model


def checkpoint_covers_taxonomy(path: Path = CLASSIFIER_WEIGHTS) -> bool:
    if not path.is_file():
        return False
    try:
        import torch
    except ImportError:
        return False
    checkpoint = torch.load(path, map_location="cpu", weights_only=False)
    return set(checkpoint.get("class_names", [])) == set(class_names())


def build_classifier(choice: str = "auto"):
    taxonomy = load_taxonomy()
    if choice == "mobilenet" or (choice == "auto" and checkpoint_covers_taxonomy()):
        if not CLASSIFIER_WEIGHTS.is_file():
            raise FileNotFoundError(f"Missing classifier weights at {CLASSIFIER_WEIGHTS}")
        _require("torch")
        _require("torchvision")
        return MobileNetClassifier(CLASSIFIER_WEIGHTS)
    if choice in {"auto", "fashion-clip"}:
        _require("torch")
        _require("transformers")
        return ZeroShotClassifier(taxonomy)
    raise ValueError(f"Unknown classifier {choice}")


def _require(module: str) -> None:
    try:
        __import__(module)
    except ImportError as exc:
        raise ImportError(f"{module} is required to classify garments") from exc


def _unit(vector: np.ndarray) -> list[float]:
    norm = float(np.linalg.norm(vector))
    if norm == 0:
        scaled = vector
    else:
        scaled = vector / norm
    return [round(float(value), 6) for value in scaled.tolist()]
