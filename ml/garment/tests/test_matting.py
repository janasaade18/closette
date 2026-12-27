"""BiRefNet: half a download, a failed start, and never waiting for the network."""

import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from quality.matting import BiRefNetMatter, explain


class MattingTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.matter = BiRefNetMatter("lite")
        self.matter.folder = Path(folder.name)
        quiet = patch("quality.matting.log")
        self.log = quiet.start()
        self.addCleanup(quiet.stop)

    def put(self, *names: str) -> None:
        for name in names:
            (self.matter.folder / name).write_text("{}", encoding="utf-8")

    def test_half_a_download_is_not_a_download(self) -> None:
        self.assertFalse(self.matter.available)
        self.put("config.json", "birefnet.py")
        self.assertFalse(self.matter.available)
        self.put("model.safetensors")
        self.assertTrue(self.matter.available)

    def test_weights_in_parts_must_all_be_there(self) -> None:
        self.put("config.json", "birefnet.py", "one.safetensors")
        index = {"weight_map": {"a": "one.safetensors", "b": "two.safetensors"}}
        (self.matter.folder / "model.safetensors.index.json").write_text(json.dumps(index), encoding="utf-8")
        self.assertFalse(self.matter.available)
        self.put("two.safetensors")
        self.assertTrue(self.matter.available)

    def test_nobody_waits_for_the_download(self) -> None:
        with patch.object(self.matter, "try_download", side_effect=lambda: time.sleep(0.5)):
            started = time.perf_counter()
            self.assertFalse(self.matter.ready())
            self.assertFalse(self.matter.ready())
            self.assertLess(time.perf_counter() - started, 0.3)
            self.matter._download.join()
        self.assertIn("downloading", self.matter.status()["problem"])

    def test_a_model_that_does_not_start_is_explained_and_not_retried_for_every_photo(self) -> None:
        self.put("config.json", "birefnet.py", "model.safetensors")
        with patch.object(self.matter, "_ensure", side_effect=ImportError("No module named 'kornia'")) as start:
            self.assertFalse(self.matter.ready())
            self.assertFalse(self.matter.ready())
        self.assertEqual(start.call_count, 1)
        status = self.matter.status()
        self.assertEqual(status["cutout"], "segformer-outline")
        self.assertIn("kornia", status["problem"])
        self.assertIn("pip install -r requirements.txt", status["problem"])

    def test_memory_errors_say_what_to_do(self) -> None:
        self.assertIn("out of memory", explain(RuntimeError("DefaultCPUAllocator: not enough memory: you tried")))


if __name__ == "__main__":
    unittest.main()
