import importlib
import os
import sys
import types
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engines import RunOptions  # noqa: E402
from imaging import load_image, to_png_bytes  # noqa: E402

PERSON = Image.new("RGB", (768, 1024), (90, 120, 150))
GARMENT = Image.new("RGB", (768, 1024), "white")
LOOK = Image.new("RGB", (768, 1024), (10, 200, 30))


class Anything:
    """Accepts the image recipe: every method returns the same object."""

    def __getattr__(self, _name):
        return lambda *args, **kwargs: self


class FakeFunction:
    """A function on Modal: `.remote()` runs it there, calling it runs it here."""

    def __init__(self, body, options):
        self.body = body
        self.options = options
        self.runners = 0
        self.calls = []
        self.answer = {"image": to_png_bytes(LOOK)}

    def __call__(self, *args):
        return self.body(*args)

    def remote(self, *args):
        self.calls.append(args)
        return self.answer

    def get_current_stats(self):
        if self.runners is None:
            raise ConnectionError("Modal didn't answer")
        return types.SimpleNamespace(num_total_runners=self.runners)


class FakeApp:
    def __init__(self, name):
        self.name = name

    def function(self, **options):
        return lambda body: FakeFunction(body, options)

    def local_entrypoint(self):
        return lambda body: body


@pytest.fixture
def modal_app(monkeypatch):
    same = lambda *args, **kwargs: lambda body: body  # noqa: E731
    fake = types.SimpleNamespace(
        App=FakeApp,
        Image=Anything(),
        Secret=types.SimpleNamespace(from_name=lambda name: name),
        concurrent=same,
        asgi_app=same,
    )
    # Set first, so the test also puts back what modal_app.py sets.
    monkeypatch.setenv("MODAL_IMAGE_BUILDER_VERSION", "")
    monkeypatch.delenv("MODAL_IMAGE_BUILDER_VERSION")
    monkeypatch.setitem(sys.modules, "modal", fake)
    monkeypatch.delitem(sys.modules, "modal_app", raising=False)
    yield importlib.import_module("modal_app")
    sys.modules.pop("modal_app", None)


@pytest.mark.parametrize("runners", [0, None])
def test_a_sleeping_gpu_is_never_reported_as_not_loaded(modal_app, runners):
    # Nest skips a worker that says "loaded": false, so it would never wake up.
    modal_app.dress.runners = runners
    health = modal_app.RemoteEngine().describe()
    assert health["asleep"] is True
    assert "loaded" not in health


def test_health_says_loaded_once_the_gpu_is_awake(modal_app):
    modal_app.dress.runners = 1
    health = modal_app.RemoteEngine().describe()
    assert health["loaded"] is True
    assert "asleep" not in health


def test_checking_health_does_not_start_the_gpu(modal_app):
    modal_app.RemoteEngine().describe()
    assert modal_app.dress.calls == []


def test_only_one_gpu_can_run_and_it_switches_off(modal_app):
    options = modal_app.dress.options
    assert options["max_containers"] == 1
    assert options["scaledown_window"] == modal_app.IDLE_SECONDS
    assert "min_containers" not in options


def test_a_look_goes_to_the_gpu_and_back(modal_app):
    result = modal_app.RemoteEngine().run(
        PERSON, GARMENT, "upper", RunOptions(steps=30, guidance=2.0, seed=7)
    )
    person, garment, *rest = modal_app.dress.calls[0]
    assert load_image(person, field="person").getpixel((0, 0)) == (90, 120, 150)
    assert load_image(garment, field="garment").getpixel((0, 0)) == (255, 255, 255)
    assert rest == ["upper", 30, 2.0, 7]
    assert result.getpixel((0, 0)) == (10, 200, 30)


def test_an_error_on_the_gpu_reaches_nest_with_its_reason(modal_app):
    modal_app.dress.answer = {"error": "the safety filter blocked this result"}
    with pytest.raises(RuntimeError, match="safety filter"):
        modal_app.RemoteEngine().run(PERSON, GARMENT, "upper", RunOptions())


def test_the_gpu_keeps_the_model_loaded_between_looks(modal_app, monkeypatch):
    import engines

    built = []

    class Engine:
        def run(self, person, garment, cloth_type, options):
            if cloth_type == "lower":
                raise RuntimeError("out of memory")
            return LOOK

    def build_engine(kind):
        built.append(kind)
        return Engine()

    monkeypatch.setattr(engines, "build_engine", build_engine)
    photo, piece = to_png_bytes(PERSON), to_png_bytes(GARMENT)
    first = modal_app.dress(photo, piece, "upper", 50, 2.5, 42)
    second = modal_app.dress(photo, piece, "lower", 50, 2.5, 42)
    assert load_image(first["image"], field="look").size == (768, 1024)
    assert second == {"error": "out of memory"}
    assert built == ["catvton"]


def test_it_refuses_to_start_without_a_key(modal_app, monkeypatch):
    monkeypatch.setenv("TRYON_API_KEY", " ")
    with pytest.raises(RuntimeError, match="TRYON_API_KEY"):
        modal_app.web()


def test_it_asks_for_an_image_builder_that_has_python_3_10(modal_app):
    assert os.environ["MODAL_IMAGE_BUILDER_VERSION"] == "2025.06"
