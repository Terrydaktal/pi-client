"""Compatibility import for Pi launchers that still use the inference scripts path."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from qwen_r9700_lab._aimgr import manager_module

_feed = manager_module("telemetry.pi_client")
managed = _feed.managed
Publisher = _feed.Publisher
SCHEMA = _feed.SCHEMA
FILES = _feed.FILES


def follow(directory, alive, write):
    from pi_radiance_connection import SharedTunnel

    return _feed.follow(directory, alive, write, tunnel_factory=SharedTunnel)
