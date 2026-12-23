import sys
import types
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engines import RunOptions, build_engine  # noqa: E402
from space_engine import LEFFA_SPACE  # noqa: E402

PERSON = Image.new("RGB", (768, 1024), (90, 120, 150))
GARMENT = Image.new("RGB", (768, 1024), "white")


class FakeSpace:
    """Stands in for gradio_client and huggingface_hub."""

    def __init__(self, folder):
        self.folder = folder
        self.answer = self.save("look.png", (10, 200, 30))
        self.placeholder = self.save("NSFW.jpg", (240, 240, 20))
        self.error = None
        self.connections = []
        self.request = None
        self.sizes = {}

    def save(self, name, color):
        path = self.folder / name
        Image.new("RGB", (768, 1024), color).save(path)
        return str(path)

    def result(self, timeout):
        if self.error:
            raise self.error
        return self.answer

    def cancel(self):
        return True


@pytest.fixture
def space(tmp_path, monkeypatch):
    fake = FakeSpace(tmp_path)

    class Client:
        def __init__(self, src, hf_token=None, verbose=True):
            fake.connections.append((src, hf_token))

        def submit(self, **request):
            fake.request = request
            return fake

    def handle_file(path):
        with Image.open(path) as image:  # Must exist when it is sent.
            fake.sizes[Path(path).name] = (image.size, image.getextrema())
        return Path(path).name

    monkeypatch.setitem(
        sys.modules,
        "gradio_client",
        types.SimpleNamespace(Client=Client, handle_file=handle_file),
    )
    monkeypatch.setitem(
        sys.modules,
        "huggingface_hub",
        types.SimpleNamespace(hf_hub_download=lambda *a, **k: fake.placeholder),
    )
    monkeypatch.setenv("TRYON_ENGINE", "space")
    monkeypatch.setenv("HF_TOKEN", "test-token")
    monkeypatch.delenv("TRYON_SPACE", raising=False)
    monkeypatch.delenv("TRYON_MODEL_VERSION", raising=False)
    return fake


def run(kind="upper"):
    return build_engine().run(PERSON, GARMENT, kind, RunOptions(steps=30))


def test_catvton_gets_an_empty_mask_and_returns_the_look(space):
    result = run()
    assert result.size == (768, 1024)
    assert result.getpixel((5, 5)) == (10, 200, 30)
    assert space.connections == [("multimodalart/CatVTON-zerogpu", "test-token")]
    assert space.request["api_name"] == "/submit_function"
    assert space.request["person_image"]["layers"] == ["mask.png"]
    assert space.request["show_type"] == "result only"
    size, extrema = space.sizes["mask.png"]
    assert size == (768, 1024) and extrema == ((0, 0),) * 3


@pytest.mark.parametrize(
    "kind, sent",
    [("upper", "upper"), ("outer", "upper"), ("lower", "lower"), ("overall", "overall")],
)
def test_catvton_cloth_types(space, kind, sent):
    run(kind)
    assert space.request["cloth_type"] == sent


@pytest.mark.parametrize(
    "kind, sent, model",
    [
        ("upper", "upper_body", "viton_hd"),
        ("outer", "upper_body", "viton_hd"),
        ("lower", "lower_body", "dress_code"),
        ("overall", "dresses", "dress_code"),
    ],
)
def test_leffa_uses_the_first_of_three_pictures(space, monkeypatch, kind, sent, model):
    monkeypatch.setenv("TRYON_SPACE", LEFFA_SPACE)
    space.answer = (space.answer, space.placeholder, space.placeholder)
    assert run(kind).getpixel((5, 5)) == (10, 200, 30)
    assert space.request["vt_garment_type"] == sent
    assert space.request["vt_model_type"] == model


def test_each_space_has_its_own_cache_version(space, monkeypatch):
    first = build_engine().version
    monkeypatch.setenv("TRYON_SPACE", LEFFA_SPACE)
    assert build_engine().version != first


def test_the_safety_placeholder_is_an_error(space):
    space.answer = space.placeholder
    with pytest.raises(RuntimeError, match="safety filter"):
        run()


@pytest.mark.parametrize(
    "error, message",
    [
        (ValueError("You have exceeded your ZeroGPU runs limit."), "used up"),
        (ValueError("You have exceeded your GPU quota (120s requested)"), "used up"),
        (TimeoutError(), "busy"),
        (ValueError("Invalid user token."), "token is wrong"),
        (ConnectionError("boom"), "did not answer"),
    ],
)
def test_errors_are_readable_and_the_next_try_reconnects(space, error, message):
    engine = build_engine()
    space.error = error
    with pytest.raises(RuntimeError, match=message):
        engine.run(PERSON, GARMENT, "upper", RunOptions())
    space.error = None
    engine.run(PERSON, GARMENT, "upper", RunOptions())
    assert len(space.connections) == 2
