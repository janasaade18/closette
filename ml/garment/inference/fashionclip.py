"""The one FashionCLIP in memory, shared by type, pattern and texture."""

from __future__ import annotations

from paths import FASHIONCLIP_DIR, require_local_model

from inference.device import LOADING, place, running_on

_shared = None


def shared():
    """(model, processor, device)"""
    global _shared
    with LOADING:
        if _shared is None:
            from PIL import Image
            from transformers import CLIPModel, CLIPProcessor

            folder = require_local_model(FASHIONCLIP_DIR, "FashionCLIP")
            processor = CLIPProcessor.from_pretrained(folder, local_files_only=True)
            model = CLIPModel.from_pretrained(folder, local_files_only=True).eval()
            picture = Image.new("RGB", (224, 224), (120, 90, 60))

            def run(candidate, device, _dtype):
                return image_vectors(candidate, processor, device, [picture]).float().cpu().numpy()

            model, device, _ = place("fashion-clip", model, run)
            _shared = (model, processor, device)
        return _shared


def image_vectors(model, processor, device, images):
    """One unit vector per image."""
    import torch

    inputs = processor(images=images, return_tensors="pt")
    with running_on(device), torch.no_grad():
        return _unit(model.get_image_features(**{key: value.to(device) for key, value in inputs.items()}))


def text_vectors(model, processor, device, texts):
    """One unit vector per text."""
    import torch

    inputs = processor(text=list(texts), return_tensors="pt", padding=True)
    with running_on(device), torch.no_grad():
        return _unit(model.get_text_features(**{key: value.to(device) for key, value in inputs.items()}))


def _unit(features):
    import torch

    # Newer transformers versions return an object here instead of a tensor.
    if not isinstance(features, torch.Tensor):
        features = features.pooler_output
    return features / features.norm(dim=-1, keepdim=True)
