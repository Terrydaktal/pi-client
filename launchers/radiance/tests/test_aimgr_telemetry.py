"""Pi reads aimgr v1 without importing any server-side packages."""

from pathlib import Path
import socket
from unittest.mock import Mock


def test_launcher_uses_authenticated_manager_feed(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts"))
    import pi_aimgr_telemetry as feed
    import pi_radiance_connection as connection

    tunnel = Mock()
    tunnel.return_value.poll.return_value = None
    monkeypatch.setattr(connection, "SharedTunnel", tunnel)
    http = Mock()
    monkeypatch.setattr(feed.http.client, "HTTPConnection", http)
    response = http.return_value.getresponse.return_value = Mock()
    response.__enter__ = lambda self: self
    response.__exit__ = lambda *args: False
    response.status = 200
    response.getheader.return_value = "application/x-ndjson"
    response.readline.return_value = b""
    monkeypatch.setattr(feed.time, "sleep", lambda _: None)
    write = Mock()
    feed.follow(tmp_path, Mock(side_effect=[True, False, False]), write)
    tunnel.assert_called_once_with(feed.tunnel_path())
    http.return_value.request.assert_called_once_with("GET", "/v1/manager/telemetry?stream=true&include=hardware,cache")
    assert write.call_args_list[0].args[0] == "aimgr-feed"


def test_dedicated_monitor_uses_ssh_without_a_local_listener(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts"))
    import pi_aimgr_telemetry as feed

    monkeypatch.setenv("XDG_RUNTIME_DIR", str(tmp_path))
    child = Mock()
    child.poll.return_value = None

    def start(argv, *, stdin, stdout):
        assert stdin is stdout
        assert argv[-3:] == ["-W", "127.0.0.1:18000", "ai"]
        server = stdout.dup()
        child.terminate.side_effect = server.close
        server.sendall(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n"
            b"Connection: close\r\n\r\n"
            b'{"schema":"urn:aimgr:telemetry:v1","hardware":{"edge_millicelsius":33000,"junction_millicelsius":47000,"fan_percent":45}}\n'
        )
        server.shutdown(socket.SHUT_WR)
        return child

    monkeypatch.setattr(feed.subprocess, "Popen", start)
    monkeypatch.setattr(feed.time, "sleep", lambda _: None)
    write = Mock()
    feed.follow(tmp_path, Mock(side_effect=[True, False]), write, host="ai")
    assert write.call_args_list[0].args[1]["transport"] == "aimgr-ssh"
    assert write.call_args_list[1].args[1]["fan_percent"] == 45
    child.wait.assert_called_once()
