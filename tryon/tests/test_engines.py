import sys
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engines import CatVTONEngine  # noqa: E402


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
