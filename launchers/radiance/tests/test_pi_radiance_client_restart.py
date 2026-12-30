"""Exercise desktop client selection across a Radiance supervisor restart."""

import importlib.machinery
import importlib.util
import json
import os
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
    # Desktop config discovery exports these during module initialisation.
    # Restore the caller's environment even when a test imports the real launcher.
    monkeypatch.setattr(os, "environ", os.environ.copy())
    loader = importlib.machinery.SourceFileLoader(
        "pi_remote_qwen_radiance_test", str(LAUNCHER)
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    launcher = importlib.util.module_from_spec(spec)
    loader.exec_module(launcher)
    return launcher


def test_native_handler_refreshes_checks_without_changing_open_connections(tmp_path, monkeypatch):
    monkeypatch.setenv("COHERENCE_PI_CLIENT_ROOT", str(pi_client_root()))
    launcher = load_launcher(monkeypatch)
    monkeypatch.setattr(launcher, "SCRIPTS", tmp_path)
    source = tmp_path / "pi_native_connection.py"
    source.write_text("layout = 'old'\ndef serve_connection(): return layout\n")
    first = launcher.load_native_handler()
    source.write_text("layout = 'current'\ndef serve_connection(): return layout\n")
    assert launcher.load_native_handler()() == "current"
    assert first() == "old"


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

    monkeypatch.setattr(launcher, "load_native_handler", lambda: serve_connection)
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


@pytest.mark.parametrize("with_model", [False, True])
@pytest.mark.parametrize(
    ("explicit_staging", "explicit_recovery"),
    [
        pytest.param(False, False, id="managed-config"),
        pytest.param(False, True, id="explicit-recovery"),
        pytest.param(True, False, id="explicit-staging"),
    ],
)
def test_radiance_restart_selects_the_current_desktop_client(
    tmp_path, monkeypatch, explicit_staging, explicit_recovery, with_model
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
    if with_model:
        record["model"] = {"provider": "qwen4-r9700", "id": "qwen4-35b-a3b-uncensored"}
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

    connection = Mock()
    monkeypatch.setattr(
        launcher,
        "subprocess",
        SimpleNamespace(run=prepare_client, Popen=start_client, PIPE=subprocess.PIPE),
    )
    monkeypatch.setattr(launcher, "select_launch_model", Mock())
    monkeypatch.setattr(launcher, "terminal", lambda: nullcontext((sys.stdin, None)))

    args, pi_args = launcher.options(
        ["--no-install", "--no-backend-start", "--thinking", "xhigh", "--", "Start fixture"]
    )
    directory = tmp_path / "connection"
    directory.mkdir()
    location = SimpleNamespace(state=directory / "status.json", local_port=8012)
    initial = launcher.prepare(args, location.local_port, location.state, pi_args)
    with pytest.raises(launcher.SupervisorRestart) as raised:
        launcher.run_session(args, initial, location, connection, pi_args)
    resume, saved, port = raised.value.args
    assert port == location.local_port
    assert "Start fixture" not in resume
    assert resume[-2:] == ["--session", str(session)]
    assert saved.stat().st_mode & 0o777 == 0o600
    execute = Mock()
    monkeypatch.setattr(launcher.os, "execve", execute)
    launcher.restart_supervisor(args, resume, saved, port)
    _, argv, env = execute.call_args.args
    assert ("QWEN_PI_STAGED_ROOT" in env) == explicit_staging
    assert env[launcher.SUPERVISOR_RESTORE] == str(saved)
    assert argv[2:] == ["--no-install", "--thinking", "xhigh", "--reuse-existing", "--session", str(session)]
    assert "--" not in argv and "--model" not in argv and "--provider" not in argv
    assert env["QWEN_PI_RESTART_PORT"] == "8012"
    args, resume = launcher.options(argv[2:])
    assert args.no_backend_start and args.no_install
    monkeypatch.setenv(launcher.SUPERVISOR_RESTORE, str(saved))
    with pytest.raises(launcher.LaunchError, match="does not match"):
        launcher.supervisor_restore(tmp_path, ["--session", "other"])
    monkeypatch.setenv(launcher.SUPERVISOR_RESTORE, str(saved))
    restore, request = launcher.supervisor_restore(tmp_path, resume)
    assert request.model == (("qwen4-r9700", "qwen4-35b-a3b-uncensored") if with_model else None)
    resume = launcher.restart_args(resume, request.session, request.model, request.api_key_provider)
    assert launcher.SUPERVISOR_RESTORE not in launcher.os.environ
    resumed_config = launcher.prepare(args, location.local_port, location.state, resume,
                              prefer_resident=False, restart_model=request.model,
                              restart_session=request.session)
    assert launcher.run_session(args, resumed_config, location, connection, resume, restore=restore) == 7
    assert not saved.exists()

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
    assert connection.call_count == 2
    assert connection.return_value.close.call_count == 2


@pytest.mark.parametrize(("arguments", "expected"), [
    ([], ["--thinking", "xhigh", "--session", "last"]),
    (["--thinking", "low"], ["--thinking", "low", "--session", "last"]),
    (["--no-install", "--thinking=xhigh", "--session", "last"],
     ["--thinking", "xhigh", "--session", "last"]),
    (["--session", "a b.jsonl"], ["--session", "a b.jsonl"]),
    (["--session=abc"], ["--session=abc"]),
    (["-c"], ["-c"]),
    (["--new"], []),
    (["--no-session"], ["--", "--no-session"]),
    (["--", "-p", "a b"], ["--", "-p", "a b"]),
    (["--dry-run"], ["--dry-run", "--thinking", "xhigh", "--session", "last"]),
])
def test_desktop_command_executes_recognised_supervisor(monkeypatch, arguments, expected):
    launcher = load_launcher(monkeypatch)
    execute = Mock()
    monkeypatch.setattr(launcher.os, "execv", execute)
    launcher.desktop_entry(arguments)
    execute.assert_called_once_with(LAUNCHER, [str(LAUNCHER), "--no-install", *expected])


def test_desktop_command_cannot_recurse_into_public_link(tmp_path, monkeypatch):
    command = tmp_path / "bin/pi"
    command.parent.mkdir()
    command.symlink_to(LAUNCHER)
    monkeypatch.setenv("QWEN_PI_STAGED_ROOT", str(tmp_path))
    launcher = load_launcher(monkeypatch)
    with pytest.raises(ValueError, match="own launcher"):
        launcher.desktop_entry(["--version"])
    with pytest.raises(ValueError, match="requires a value"):
        launcher.desktop_arguments(["--thinking"])


@pytest.mark.parametrize("flag", ["--version", "--fork-version"])
def test_public_pi_uses_selected_private_sdk_for_version(tmp_path, flag):
    public = tmp_path / "pi"
    public.symlink_to(LAUNCHER)
    runtime = tmp_path / "runtime"
    sdk = runtime / "bin/pi"
    sdk.parent.mkdir(parents=True)
    sdk.write_text("#!/usr/bin/python3\nimport sys\nprint(sys.argv[1:])\n")
    sdk.chmod(0o700)
    config = tmp_path / ".config/qwen-r9700/pi-radiance/client.json"
    config.parent.mkdir(parents=True)
    config.write_text(json.dumps({"clientRoot": str(pi_client_root()), "runtimeRoot": str(runtime)}))
    config.chmod(0o600)
    result = subprocess.run(
        [public, flag], cwd=tmp_path, env={"HOME": str(tmp_path), "PATH": "/usr/bin"},
        capture_output=True, text=True, check=True, timeout=5,
    )
    assert result.stdout.strip() == repr([flag])
    assert not (tmp_path / ".pi").exists()
