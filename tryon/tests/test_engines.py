import sys
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engines import CatVTONEngine, SafetyBlocked, generate_unblocked  # noqa: E402


def test_first_safe_result_is_returned_without_retrying():
    seeds = []

    def generate(seed):
        seeds.append(seed)
        return Image.new("RGB", (4, 4), (1, 2, 3))

    result = generate_unblocked(generate, 42, lambda _image: False)
    assert result.getpixel((0, 0)) == (1, 2, 3)
    assert seeds == [42]


def test_a_blocked_seed_is_retried_with_the_next_seed():
    seeds = []

    def generate(seed):
        seeds.append(seed)
        return Image.new("RGB", (4, 4), (seed % 256, 0, 0))

    result = generate_unblocked(generate, 42, lambda image: image.getpixel((0, 0))[0] == 42)
    assert seeds == [42, 43]
    assert result.getpixel((0, 0)) == (43, 0, 0)


def test_gives_up_after_every_attempt_is_blocked():
    seeds = []

    def generate(seed):
        seeds.append(seed)
        return Image.new("RGB", (4, 4))

    with pytest.raises(SafetyBlocked, match="safety filter"):
        generate_unblocked(generate, 42, lambda _image: True, attempts=3)
    assert seeds == [42, 43, 44]


@pytest.fixture
def engine(tmp_path, monkeypatch):
    folder = tmp_path / "resource" / "img"
    folder.mkdir(parents=True)
    Image.linear_gradient("L").convert("RGB").save(folder / "NSFW.jpg")
    monkeypatch.setenv("CATVTON_REPO", str(tmp_path))
    return CatVTONEngine()


def test_placeholder_from_the_safety_filter_is_recognised(engine):
    placeholder = Image.open(Path(engine.repo, "resource", "img", "NSFW.jpg"))
    assert engine._is_blocked(placeholder.resize((768, 1024)))


def test_a_normal_result_is_not_blocked(engine):
    assert not engine._is_blocked(Image.new("RGB", (768, 1024), (180, 150, 130)))


def test_nothing_is_blocked_without_the_placeholder(monkeypatch, tmp_path):
    monkeypatch.setenv("CATVTON_REPO", str(tmp_path))
    assert not CatVTONEngine()._is_blocked(Image.new("RGB", (768, 1024)))


def test_mask_device_defaults_to_cuda_and_respects_env(monkeypatch):
    monkeypatch.delenv("CATVTON_MASK_DEVICE", raising=False)
    assert CatVTONEngine().mask_device == "cuda"
    monkeypatch.setenv("CATVTON_MASK_DEVICE", "cpu")
    assert CatVTONEngine().mask_device == "cpu"
