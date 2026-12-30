"""Exercise the native connection with a synthetic SSH master and socket pairs."""

import importlib
import io
import json
import os
import signal
import socket
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest


ROOT = Path(__file__).resolve().parents[1]
READY = "COHERENCE_QWEN4_CONNECTION_READY"
STATE = "COHERENCE_QWEN4_CONNECTION_STATE "
INVOCATION = "a" * 32

SSH = r'''#!/usr/bin/env python3
import json
import os
import socket
import sys
from pathlib import Path

args = sys.argv[1:]
assert "BatchMode=yes" in args and "ai" in args
control_path = Path(args[args.index("-S") + 1])
event = json.dumps({"args": args, "pid": os.getpid()}) + "\n"
with open(os.environ["TEST_SSH_EVENTS"], "ab", buffering=0) as log:
    log.write(event.encode())
if "-O" in args:
    command = args[args.index("-O") + 1]
    if command == "exit":
        control_path.unlink(missing_ok=True)
    else:
        assert command == "check"
    sys.exit(int(command == "check" and not control_path.exists()))
if "-L" in args:
    assert "ExitOnForwardFailure=yes" in args
    with socket.socket(socket.AF_UNIX) as master:
        master.bind(str(control_path))
    sys.exit(0)

assert control_path.exists() and "ProxyCommand=false" in args
profile = json.loads(os.environ["TEST_PROFILE"])
if args[-1] == "cat":
    sys.stdout.write(sys.stdin.readline())
    sys.stdout.flush()
    sys.stdin.read()
elif args[-2:] == ["~/.local/bin/aimgr", "request"]:
    assert "StrictHostKeyChecking=yes" in args
    assert sys.stdin.read()
    if os.environ.get("TEST_SSH_BUSY"):
        print(json.dumps({"target": "qwen4", "state": "busy", "reason": "gpu-busy"}))
        sys.exit(76)
    receipt = {"target": "qwen4", "state": "starting", "invocation_id": "a" * 32,
               "active_invocation_id": "a" * 32}
    if previous := os.environ.get("TEST_SSH_PREVIOUS_BACKEND"):
        receipt.update(stopped=True, previous_backend=previous)
    print(json.dumps(receipt))
elif args[-5:] == ["systemctl", "--user", "is-active", "--quiet", profile["unit"]]:
    sys.exit(3 if os.environ.get("TEST_SSH_OFFLINE") else 0)
elif "--property=InvocationID" in args:
    print("a" * 32)
elif "--property=ActiveState" in args:
    print("active")
elif args[-4:] == ["podman", "container", "inspect", profile["container"]]:
    release = "unexpected" if os.environ.get("TEST_SSH_WRONG_RELEASE") else profile["release"]
    source = "/mnt/ai-nvme/llm/qwen/runtime/qwen4/releases/" + release
    config = source.replace("/runtime/", "/services/")
    if not os.environ.get("TEST_SSH_OLD_LAYOUT"):
        source = "/mnt/ai-nvme/chat/engines/radiance-native/qwen4-r9700/releases/" + release
        config = "/mnt/ai-nvme/chat/deployments/qwen4-35b-a3b-uncensored/services/releases/" + release
        if os.environ.get("TEST_SSH_NESTED_LAYOUT") or os.environ.get("TEST_SSH_PREVIOUS_LAYOUT"):
            source = source.replace("/chat/", "/llm/chat/")
            config = config.replace("/chat/", "/llm/chat/")
        if os.environ.get("TEST_SSH_PREVIOUS_LAYOUT"):
            source = source.replace("/chat/engines/", "/engines/")
    if os.environ.get("TEST_SSH_WRONG_CONFIG"):
        config = source
    print(json.dumps([{
        "Image": "sha256:" + profile["image"], "State": {"Running": True}, "Mounts": [
            {"Source": source + "/radiance", "Destination": "/opt/radiance/bin/radiance", "RW": False},
            {"Source": config + "/radiance.yaml", "Destination": "/etc/radiance.yaml", "RW": False},
        ],
    }]))
else:
    sys.exit(90)
'''


class ConnectionOutput(io.StringIO):
    def __init__(self):
        super().__init__()
        self.ready = threading.Event()

    def write(self, line):
        result = super().write(line)
        if READY + "\n" in self.getvalue():
            self.ready.set()
        return result

    def states(self):
        return [json.loads(line.removeprefix(STATE)) for line in self.getvalue().splitlines()
                if line.startswith(STATE)]


@pytest.fixture
def transport(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "scripts"))
    native = importlib.import_module("pi_native_connection")
    pi = ROOT / "integrations/pi"
    profile = json.loads((pi / "backend-lifecycle.json").read_text())["backends"]["qwen4"]
    runtime = tmp_path / "r"
    agent = tmp_path / "agent"
    runtime.mkdir(mode=0o700)
    agent.mkdir(mode=0o700)
    models_file = agent / "models.json"
    models_file.write_bytes((pi / profile["modelFile"]).read_bytes())
    ssh = tmp_path / "ssh"
    ssh.write_text(SSH)
    ssh.chmod(0o700)
    log = tmp_path / "ssh-events.jsonl"
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(runtime))
    monkeypatch.setenv("TEST_SSH_EVENTS", str(log))
    monkeypatch.setenv("TEST_PROFILE", json.dumps(profile))
    monkeypatch.setenv("PATH", f"{tmp_path}:{os.environ['PATH']}")

    api_probe = threading.Event()

    @contextmanager
    def probe_socket():
        def connect(address):
            assert address == ("127.0.0.1", profile["localPort"])
            api_probe.set()
            if os.environ.get("TEST_NATIVE_API_DOWN"):
                raise ConnectionRefusedError

        yield SimpleNamespace(connect=connect, set_remaining_timeout=lambda: None)

    def api_reply(path):
        route = urlsplit(path)
        if route.path == "/v1/chat/health":
            if not route.query:
                return 503, b"{}"
            assert parse_qs(route.query) == {"model": [profile["model"]]}
            return 503, json.dumps({"status": "cold", "model": profile["model"]}).encode()
        if route.path == "/v1/chat/models":
            assert parse_qs(route.query) == {"model": [profile["model"]]}
            return 200, json.dumps({"data": [{"id": profile["model"],
                                               "max_model_len": profile["contextWindow"]}]}).encode()
        assert route.path == "/v1/chat/scheduling"
        assert parse_qs(route.query) == {"model": [profile["model"]]}
        return 200, json.dumps({"schema": "urn:qwen-r9700:chat-scheduling:v1", "max_priority": 2,
                                "tool_grace_seconds": 2}).encode()

    class SyntheticHTTPConnection:
        def __init__(self, host, port):
            assert host == "127.0.0.1" and port == profile["localPort"]

        def request(self, method, path):
            assert method == "GET"
            self.path = path

        @contextmanager
        def getresponse(self):
            status, body = api_reply(self.path)
            yield SimpleNamespace(status=status, read=io.BytesIO(body).read)

        def close(self):
            pass

    monkeypatch.setattr(native, "ProbeSocket", probe_socket)
    monkeypatch.setattr(native.http.client, "HTTPConnection", SyntheticHTTPConnection)
    state = runtime / f"pi-qwen4-radiance-{os.getuid()}"

    def events():
        return [json.loads(line) for line in log.read_text().splitlines()]

    stopping = threading.Event()
    with ThreadPoolExecutor(max_workers=2) as executor, ExitStack() as sockets:
        def connect(*, reuse_existing=True, start_if_idle=False):
            client, server = socket.socketpair()
            sockets.enter_context(client)
            output = ConnectionOutput()
            request = {"backend": "qwen4", "reuseExisting": reuse_existing, "startIfIdle": start_if_idle}

            def run():
                with server:
                    return native.serve_connection(request, server, output, stopping, models_file=models_file)

            return client, output, executor.submit(run)

        try:
            yield SimpleNamespace(connect=connect, connection_failure=native.ConnectionFailure,
                                  events=events, profile=profile, state=state, api_probe=api_probe)
        finally:
            stopping.set()


def test_direct_pi_entry_checks_existing_service_without_starting_it(transport, tmp_path, monkeypatch):
    monkeypatch.setenv("TEST_SSH_OFFLINE", "1")
    pi = tmp_path / "pi"
    pi.symlink_to("/usr/bin/false")
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path / "agent"))
    result = subprocess.run(
        [ROOT / "scripts/pi-qwen4-radiance"], capture_output=True, text=True, timeout=10,
    )
    assert result.returncode != 0
    assert "is offline on ai" in result.stderr, result.stderr
    commands = [event["args"] for event in transport.events()]
    assert any("is-active" in args for args in commands)
    assert not any("request" in args or "start" in args for args in commands)


@pytest.mark.parametrize("layout_flag", [None, "TEST_SSH_OLD_LAYOUT", "TEST_SSH_NESTED_LAYOUT", "TEST_SSH_PREVIOUS_LAYOUT"])
def test_attach_clients_share_the_authenticated_forward_until_last_eof(transport, monkeypatch, layout_flag):
    if layout_flag:
        monkeypatch.setenv(layout_flag, "1")
    transport.state.mkdir(mode=0o700)
    invocation = transport.state / "invocation"
    invocation.write_text(INVOCATION + "\n")
    first, first_output, first_result = transport.connect()
    assert first_output.ready.wait(5), first_result.exception(timeout=1)
    second, second_output, second_result = transport.connect()
    assert second_output.ready.wait(5), second_result.exception(timeout=1)

    first.shutdown(socket.SHUT_WR)
    assert first_result.result(timeout=5) == 0
    assert (transport.state / "ssh").exists()
    assert not second_result.done()

    second.shutdown(socket.SHUT_WR)
    assert second_result.result(timeout=5) == 0
    assert not (transport.state / "ssh").exists()
    assert invocation.read_text() == INVOCATION + "\n"
    commands = [event["args"] for event in transport.events()]
    master, = [args for args in commands if "-L" in args]
    assert master[master.index("-L") + 1] == (
        f"127.0.0.1:{transport.profile['localPort']}:127.0.0.1:18000"
    )
    assert sum(args[-1] == "cat" for args in commands) == 2
    assert sum("exit" in args and "-O" in args for args in commands) == 1
    assert all("-O" in args or "-L" in args or args[-1] == "cat" or "is-active" in args or
               "--property=InvocationID" in args or "inspect" in args for args in commands)


@pytest.mark.parametrize("previous", ["", "glimmer", "future.engine-v2"])
def test_handover_needs_only_the_destination_profile(transport, monkeypatch, previous):
    monkeypatch.setenv("TEST_SSH_PREVIOUS_BACKEND", previous)
    client, output, result = transport.connect(reuse_existing=False)
    assert output.ready.wait(3), result.exception(timeout=1)
    assert (transport.state / "invocation").read_text() == INVOCATION + "\n"
    client.shutdown(socket.SHUT_WR)
    assert result.result(timeout=5) == 0
    assert sum(event["args"][-1] == "request" for event in transport.events()) == 1


def test_failed_attach_does_not_attempt_client_side_rollback(transport, monkeypatch):
    from unittest.mock import Mock

    native = importlib.import_module("pi_native_connection")
    command = Mock(wraps=native.remote_command)
    monkeypatch.setattr(native, "remote_command", command)
    monkeypatch.setenv("TEST_SSH_PREVIOUS_BACKEND", "qwen38")
    monkeypatch.setenv("TEST_SSH_WRONG_CONFIG", "1")
    _, output, result = transport.connect(reuse_existing=False)
    with pytest.raises(transport.connection_failure, match="release and service invocation"):
        result.result(timeout=5)
    assert not output.ready.is_set()
    command.assert_called_once()
    assert not (transport.state / "invocation").exists()
    assert sum(event["args"][-1] == "request" for event in transport.events()) == 1


def test_start_if_idle_reports_busy_and_releases_its_forward(transport, monkeypatch):
    monkeypatch.setenv("TEST_SSH_BUSY", "1")
    _, output, result = transport.connect(reuse_existing=False, start_if_idle=True)
    assert result.result(timeout=5) == 75
    assert output.states()[-1] == {"state": "busy", "reason": "gpu-busy"}
    assert not output.ready.is_set()
    assert not (transport.state / "invocation").exists()
    assert not (transport.state / "ssh").exists()


@pytest.mark.parametrize("mismatch", ["TEST_SSH_WRONG_RELEASE", "TEST_SSH_WRONG_CONFIG"])
def test_wrong_release_never_publishes_native_readiness(transport, monkeypatch, mismatch):
    monkeypatch.setenv(mismatch, "1")
    _, output, result = transport.connect()
    with pytest.raises(transport.connection_failure, match="release and service invocation"):
        result.result(timeout=5)
    assert not output.ready.is_set()
    assert not (transport.state / "ssh").exists()


@pytest.mark.parametrize("ready", [True, False], ids=["ready", "starting"])
def test_keep_backend_releases_the_channel_without_another_gpu_operation(transport, monkeypatch, ready):
    if not ready:
        monkeypatch.setenv("TEST_NATIVE_API_DOWN", "1")
    client, output, result = transport.connect(reuse_existing=False, start_if_idle=True)
    expected = output.ready if ready else transport.api_probe
    assert expected.wait(5), result.exception(timeout=1)
    assert (transport.state / "invocation").read_text() == INVOCATION + "\n"
    client.sendall(b"keep-backend\n")
    assert result.result(timeout=5) == 0
    assert output.ready.is_set() is ready
    assert not (transport.state / "invocation").exists()
    assert not (transport.state / "ssh").exists()
    assert sum(event["args"][-2:] == ["~/.local/bin/aimgr", "request"] for event in transport.events()) == 1


def test_ssh_channel_death_ends_native_connection(transport):
    _, output, result = transport.connect()
    assert output.ready.wait(5), result.exception(timeout=1)
    hold, = [event for event in transport.events() if event["args"][-1] == "cat"]
    os.kill(hold["pid"], signal.SIGTERM)
    with pytest.raises(transport.connection_failure, match="SSH"):
        result.result(timeout=5)
    assert not (transport.state / "ssh").exists()


def test_desktop_master_survives_pi_exit(transport, monkeypatch, tmp_path):
    import pi_radiance_connection

    monkeypatch.setattr(pi_radiance_connection, "owns_listener", lambda pid, port: port == 18000)
    transport.profile["localPort"] = 18000
    models = tmp_path / "agent/models.json"
    definitions = json.loads(models.read_bytes())
    definitions["providers"]["qwen4-r9700"]["baseUrl"] = "http://127.0.0.1:18000/v1"
    models.write_text(json.dumps(definitions))
    path = transport.state.parent / "aimgr-tunnel/ssh"
    path.parent.mkdir()
    with socket.socket(socket.AF_UNIX) as master:
        master.bind(str(path))
        master.listen()
        client, output, result = transport.connect()
        assert output.ready.wait(5)
        client.shutdown(socket.SHUT_WR)
        assert result.result(timeout=5) == 0
        assert path.is_socket()
    assert all("-L" not in event["args"] and "exit" not in event["args"]
               and "cat" not in event["args"] for event in transport.events())
