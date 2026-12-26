"""Each model runs on the fastest chip that gives the same answer (no torch needed)."""

import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from inference import device as module


class FakeModel:
    where = "cpu"

    def to(self, device, dtype=None):
        self.where = device.type
        return self

    def eval(self):
        return self


def fake_torch(cuda=False, mps=False):
    torch = types.ModuleType("torch")
    torch.__version__ = "9"
    torch.float32, torch.float16 = "f32", "f16"
    torch.device = lambda name: types.SimpleNamespace(type=name)
    torch.cuda = types.SimpleNamespace(is_available=lambda: cuda, get_device_name=lambda _index: "Card")
    torch.backends = types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: mps))
    return torch


class DeviceTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file = Path(folder.name) / "devices.json"
        for item in (
            patch.object(module, "CHOICES_FILE", self.file),
            patch.dict("os.environ", {"CLOSETTE_DEVICE": ""}),
        ):
            item.start()
            self.addCleanup(item.stop)

    def place(self, torch, seconds, answers=None, **options):
        self.runs = []

        def run(model, device, dtype):
            self.runs.append((device.type, dtype))
            self.assertEqual(model.where, device.type)
            time.sleep(seconds[device.type])
            answer = (answers or {}).get(device.type, [1.0, 2.0, 3.0])
            if isinstance(answer, Exception):
                raise answer
            return np.array(answer)

        original = FakeModel()
        with patch.dict(sys.modules, {"torch": torch}):
            model, device, dtype = module.place("m", original, run, **options)
        self.assertEqual(original.where, "cpu")
        self.assertEqual(model.where, device.type)
        return device.type, dtype

    def test_a_mac_uses_its_graphics_chip_and_remembers(self) -> None:
        torch = fake_torch(mps=True)
        self.assertEqual(self.place(torch, {"cpu": 0.05, "mps": 0.001}, half_on_cuda=True), ("mps", "f32"))
        self.assertIn(("cpu", "f32"), self.runs)
        self.assertEqual(self.place(torch, {"cpu": 0.05, "mps": 0.001})[0], "mps")
        self.assertNotIn(("cpu", "f32"), self.runs)

    def test_a_card_that_is_slow_wrong_or_broken_is_not_used(self) -> None:
        for seconds, answers in (
            ({"cpu": 0.001, "cuda": 0.05}, None),
            ({"cpu": 0.05, "cuda": 0.001}, {"cuda": [3.0, -2.0, 0.0]}),
            ({"cpu": 0.05, "cuda": 0.001}, {"cuda": [float("nan"), 2.0, 3.0]}),
            ({"cpu": 0.05, "cuda": 0.001}, {"cuda": RuntimeError("out of memory")}),
        ):
            self.file.unlink(missing_ok=True)
            self.assertEqual(self.place(fake_torch(cuda=True), seconds, answers), ("cpu", "f32"))

    def test_a_fast_card_uses_half_precision(self) -> None:
        self.assertEqual(self.place(fake_torch(cuda=True), {"cpu": 0.05, "cuda": 0.001}, half_on_cuda=True), ("cuda", "f16"))

    def test_only_a_processor(self) -> None:
        self.assertEqual(self.place(fake_torch(), {"cpu": 0}), ("cpu", "f32"))
        self.assertEqual(self.runs, [])

    def test_the_device_can_be_forced(self) -> None:
        with patch.dict("os.environ", {"CLOSETTE_DEVICE": "cpu"}):
            self.assertEqual(self.place(fake_torch(cuda=True), {"cpu": 0, "cuda": 0})[0], "cpu")
        self.assertFalse(self.file.exists())


if __name__ == "__main__":
    unittest.main()
