import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase


ROOT = Path(__file__).resolve().parents[1]


def sdk_root() -> Path:
    if selected := os.environ.get("QWEN_TEST_PI_ROOT"):
        return Path(selected)
    manifest = json.loads((ROOT / "integrations/pi/client-manifest.json").read_bytes())
    version = manifest["sdk"]["version"]
    return Path.home() / ".local/share/qwen-r9700/pi" / version / "node_modules/@earendil-works"


def sdk_runtime() -> Path:
    return sdk_root().parents[1]


class PiTestCase(TestCase):
    def temporary_directory(self) -> Path:
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return Path(directory.name)
