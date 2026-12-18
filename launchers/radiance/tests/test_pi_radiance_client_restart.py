"""Exercise desktop client selection across a Radiance supervisor restart."""

import importlib.machinery
import importlib.util
import json
import socket
import subprocess
import sys
import tempfile
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from pi_client_paths import pi_client_root

LAUNCHER = Path(__file__).resolve().parents[1] / "scripts/pi-remote-qwen-radiance"


def load_launcher(monkeypatch):
    monkeypatch.syspath_prepend(str(LAUNCHER.parent))
    loader = importlib.machinery.SourceFileLoader(
        "pi_remote_qwen_radiance_test", str(LAUNCHER)
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    launcher = importlib.util.module_from_spec(spec)
    loader.exec_module(launcher)
    return launcher


def test_native_listener_handles_a_keep_backend_command_pipelined_with_handshake(tmp_path, monkeypatch):
    monkeypatch.setenv("COHERENCE_PI_CLIENT_ROOT", str(pi_client_root()))
    launcher = load_launcher(monkeypatch)
    models_file = tmp_path / "models.json"
    command = {"backend": "qwen4", "reuseExisting": True, "startIfIdle": False}

    def serve_connection(data, peer, writer, stopping, *, models_file):
        assert data == command
        assert not stopping.is_set()
        assert models_file == tmp_path / "models.json"
        with peer.makefile("rb") as reader:
            assert reader.readline() == b"keep-backend\n"
            assert reader.read() == b""
        writer.write("COHERENCE_QWEN4_CONNECTION_READY\n")
        writer.flush()
        return 0

    monkeypatch.setitem(sys.modules, "pi_native_connection", SimpleNamespace(serve_connection=serve_connection))
    with tempfile.TemporaryDirectory(prefix="pi-native.") as directory:
        path = Path(directory) / "native.sock"
        with launcher.native_connection_listener(path) as server:
            server.models_file = models_file
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(3)
                client.connect(str(path))
                client.sendall(json.dumps(command).encode() + b"\nkeep-backend\n")
                client.shutdown(socket.SHUT_WR)
                with client.makefile(encoding="utf-8") as reader:
                    assert reader.readline() == "COHERENCE_QWEN4_CONNECTION_READY\n"
                    prefix = "COHERENCE_QWEN4_CONNECTION_STATE "
                    line = reader.readline()
                    assert line.startswith(prefix)
                    assert json.loads(line[len(prefix):]) == {"state": "exit", "code": 0}
                    assert not reader.read()


@pytest.mark.parametrize(
    ("explicit_staging", "explicit_recovery"),
    [
        pytest.param(False, False, id="managed-config"),
        pytest.param(False, True, id="explicit-recovery"),
        pytest.param(True, False, id="explicit-staging"),
    ],
)
def test_radiance_restart_selects_the_current_desktop_client(
    tmp_path, monkeypatch, explicit_staging, explicit_recovery
):
    client_root = pi_client_root()
    old_stage = tmp_path / "old client"
    new_stage = tmp_path / "new client"
    explicit_stage = tmp_path / "explicit client"
    config = tmp_path / "qwen-r9700/pi-radiance/client.json"
    config.parent.mkdir(parents=True)

    def publish(stage):
        settings = {
            "clientRoot": str(client_root),
            "runtimeRoot": str(stage),
            "operatingPrompt": str(stage / "prompt.md"),
            "recoveryConfig": str(stage / "recovery.json"),
        }
        replacement = config.with_suffix(".new")
        replacement.write_text(json.dumps(settings))
        replacement.chmod(0o600)
        replacement.replace(config)

    publish(old_stage)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    for name in (
        "COHERENCE_PI_CLIENT_ROOT",
        "QWEN_PI_STAGED_ROOT",
        "PI_QWEN_RECOVERY_CONFIG",
    ):
        # The launcher can set these directly during import. Record absent keys too.
        monkeypatch.setenv(name, "")
        monkeypatch.delenv(name)
    if explicit_staging:
        monkeypatch.setenv("COHERENCE_PI_CLIENT_ROOT", str(client_root))
        monkeypatch.setenv("QWEN_PI_STAGED_ROOT", str(explicit_stage))
    recovery_override = tmp_path / "explicit recovery.json"
    if explicit_recovery:
        monkeypatch.setenv("PI_QWEN_RECOVERY_CONFIG", str(recovery_override))

    launcher = load_launcher(monkeypatch)

    session = tmp_path / "saved chat.jsonl"
    session.touch()
    record = {"session": str(session), "draft": "Unsent fixture draft\nSecond line"}
    prepared = []
    launched = []

    def prepare_client(argv, *, env, **_options):
        stage = Path(env["QWEN_PI_STAGED_ROOT"])
        prepared.append(argv)
        launch = {
            "argv": [str(stage / "bin/pi"), *argv[argv.index("--") + 1 :]],
            "environment": {"QWEN_PI_BUILD_PROFILE_FILES": "[]"},
            "backend": "qwen4",
            "context_window": 32768,
            "remote_port": 8084,
            "new_session_auto": False,
            "startup_if_idle": False,
            "resident_model_selected": False,
        }
        return SimpleNamespace(stdout=json.dumps(launch))

    def start_client(argv, *, env, stdin):
        assert stdin is sys.stdin
        launched.append((argv, env))
        if len(launched) == 1:
            publish(new_stage)
            handoff = Path(env["QWEN_PI_RESTART_REQUEST"])
            handoff.write_text(json.dumps(record))
            handoff.chmod(0o600)
            return SimpleNamespace(returncode=0, poll=lambda: 0)

        restore = Path(env["QWEN_PI_RESTART_RESTORE"])
        assert json.loads(restore.read_text()) == record
        restore.unlink()
        return SimpleNamespace(returncode=7, poll=lambda: 7)

    preload = Mock(return_value=Mock(activate=Mock(return_value=None)))
    connection = Mock()
    monkeypatch.setattr(
        launcher,
        "subprocess",
        SimpleNamespace(run=prepare_client, Popen=start_client, PIPE=subprocess.PIPE),
    )
    monkeypatch.setattr(launcher, "select_launch_model", Mock())
    monkeypatch.setattr(launcher, "terminal", lambda: nullcontext((sys.stdin, None)))
    monkeypatch.setattr(launcher, "PreloadedPi", preload)

    args, pi_args = launcher.options(
        ["--no-install", "--no-backend-start", "--", "Start fixture"]
    )
    location = SimpleNamespace(state=tmp_path / "status.json", local_port=8012)
    initial = launcher.prepare(args, location.local_port, location.state, pi_args)
    assert launcher.run_session(args, initial, location, connection, pi_args) == 7

    first_stage, restart_stage = (
        (explicit_stage, explicit_stage) if explicit_staging else (old_stage, new_stage)
    )
    assert [Path(argv[0]) for argv, _ in launched] == [
        first_stage / "bin/pi",
        restart_stage / "bin/pi",
    ]
    assert [Path(env["QWEN_PI_STAGED_ROOT"]) for _, env in launched] == [
        first_stage,
        restart_stage,
    ]
    assert [env["QWEN_PI_DESKTOP_CONFIG"] for _, env in launched] == [
        "" if explicit_staging else str(config)
    ] * 2
    assert launched[-1][0][-2:] == ["--session", str(session)]
    assert "Start fixture" not in launched[-1][0]
    assert prepared[-1][prepared[-1].index("--restart-session") + 1] == str(session)
    if not explicit_staging:
        assert str(new_stage / "prompt.md") in launched[-1][0]
        recovery = (
            recovery_override if explicit_recovery else new_stage / "recovery.json"
        )
        assert launched[-1][1]["PI_QWEN_RECOVERY_CONFIG"] == str(recovery)
    preload.assert_not_called()
    connection.assert_called_once()
