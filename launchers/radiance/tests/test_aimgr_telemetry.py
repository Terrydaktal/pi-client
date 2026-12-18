"""The legacy Pi helper binds the manager feed to the authenticated tunnel."""

from pathlib import Path
from unittest.mock import Mock


def test_launcher_uses_manager_feed(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts"))
    import pi_aimgr_telemetry as shim
    import pi_radiance_connection as connection
    from telemetry import pi_client

    follow = Mock()
    monkeypatch.setattr(pi_client, "follow", follow)
    alive, write = Mock(), Mock()
    shim.follow(tmp_path, alive, write)
    follow.assert_called_once_with(tmp_path, alive, write, tunnel_factory=connection.SharedTunnel)
    assert shim.managed is pi_client.managed
