"""Use the same external Pi checkout selected by the Coherence launchers."""

from pathlib import Path
import subprocess
import sys


def pi_client_root() -> Path:
    resolver = Path(__file__).resolve().parents[1] / "scripts/pi-client-source-root"
    selected = subprocess.check_output([sys.executable, resolver], text=True)
    return Path(selected.removesuffix("\n"))
