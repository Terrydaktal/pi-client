"""Exercise the offline connection supervisor and its direct SSH tunnel."""

import fcntl
import importlib.machinery
import importlib.util
import json
import os
import select
import signal
import socket
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from textwrap import dedent
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
loader = importlib.machinery.SourceFileLoader(
    "pi_radiance_connection", str(ROOT / "scripts/pi_radiance_connection.py")
)
spec = importlib.util.spec_from_loader(loader.name, loader)
supervisor = importlib.util.module_from_spec(spec)
loader.exec_module(supervisor)


@pytest.mark.parametrize(
    "models, expected",
    [
        ({"data": [{"id": supervisor.MODEL}]}, True),
        ({"data": [{"id": supervisor.MODEL, "max_model_len": 319000}]}, True),
        ({"data": [{"id": supervisor.MODEL, "max_model_len": 253792}]}, False),
        ({"data": [{"id": "wrong-model"}]}, False),
        ({"data": [{"id": supervisor.MODEL}, {"id": "extra"}]}, False),
        ({"data": None}, False),
        ({"data": "malformed"}, False),
        ([], False),
    ],
)
@pytest.mark.parametrize("gateway", [True, False])
def test_ready_requires_exact_model_contract(models, expected, gateway):
    endpoints = [f"/v1/chat/{op}?model={supervisor.MODEL}" for op in ("models", "health")] if gateway else ["/v1/models", "/health"]
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            seen.append(self.path)
            self.send_response(200)
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(
                json.dumps(models if self.path == endpoints[0] else {}).encode()
            )

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        assert supervisor.endpoint_ready(server.server_port, 319000, gateway=gateway) is expected
        assert seen == (endpoints if expected else endpoints[:1])
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_private_atomic_publication_rejects_symlink(tmp_path):
    tmp_path.chmod(0o700)
    path = tmp_path / "status.json"
    supervisor.publish(path, {"state": "offline"})
    assert json.loads(path.read_text()) == {"state": "offline"}
    assert path.stat().st_mode & 0o777 == 0o600
    assert path.stat().st_uid == os.getuid()
    path.unlink()
    target = tmp_path / "keep"
    target.write_text("unchanged")
    path.symlink_to(target)
    with pytest.raises(ValueError, match="unsafe connection state file"):
        supervisor.publish(path, {"state": "ready"})
    assert target.read_text() == "unchanged"


def test_diagnostics_do_not_repeat_arbitrary_worker_output():
    text = b"arbitrary secret sentinel 91340 hash mismatch"
    message = supervisor.failure_text(text)
    assert "authentication failed" in message
    assert "91340" not in message
    assert "arbitrary" not in message


@pytest.mark.parametrize(
    "output, kind",
    [
        (
            b"Radiance preflight file hash mismatch: private-sentinel",
            "release_mismatch",
        ),
        (
            b"existing Radiance container differs from the authenticated lane",
            "lane_mismatch",
        ),
        (b"the authenticated Radiance backend is not running", "backend_stopped"),
        (
            b"COHERENCE_PI_CONNECTION_FAILURE backend_start_failed\nthe backend is not running",
            "backend_start_failed",
        ),
        (b"COHERENCE_PI_CONNECTION_FAILURE backend_stop_failed\n", "backend_stop_failed"),
        (b"COHERENCE_PI_CONNECTION_FAILURE other_model_active\n", "other_model_active"),
        (b"COHERENCE_PI_CONNECTION_FAILURE gpu_busy\n", "gpu_busy"),
        (
            b"arbitrary COHERENCE_PI_CONNECTION_FAILURE backend_stop_failed",
            "connection_unavailable",
        ),
        (b"ssh: connect to host ai port 22: Connection refused", "host_unreachable"),
        (
            b"ssh: Could not resolve hostname ai: Name or service not known",
            "host_unreachable",
        ),
        (b"Permission denied (publickey)", "authentication_failed"),
        (b"SSH tunnel exited during startup", "tunnel_failed"),
        (b"local Radiance endpoint is unavailable", "tunnel_failed"),
        (b"Radiance startup warmup failed", "warmup_failed"),
        (b"curl: Connection refused", "connection_unavailable"),
        (b"unclassified private-sentinel", "connection_unavailable"),
    ],
)
def test_connection_failure_layer_comes_only_from_observed_worker_evidence(
    output, kind
):
    assert supervisor.failure_kind(output) == kind
    assert "private-sentinel" not in supervisor.failure_text(output)


def test_process_identity_is_bound_to_start_ticks():
    assert supervisor.process_start(os.getpid())
    assert supervisor.process_start(999999999) is None


def remote_readiness(tmp_path):
    helper = (ROOT / "scripts" / "pi-radiance-launch-helper").read_text()
    source = helper.split("<<'REMOTE_BACKEND'\n", 1)[1].split("\nREMOTE_BACKEND", 1)[0]
    container = "synthetic-container"
    runtime = "a" * 64
    control = tmp_path / "backend-control" / container
    control.mkdir(parents=True)
    environment = {**os.environ, "PATH": f"{tmp_path}{os.pathsep}{os.environ['PATH']}"}
    command = [
        "bash", "-c", source, "remote", container, "model", "image", "8080",
        "data", "1", runtime, "100", "0", str(tmp_path), "-", "2",
    ]
    return control, container, runtime, command, environment


@pytest.mark.parametrize("active", [False, True])
def test_remote_readiness_reports_only_active_controller_stages(tmp_path, active):
    control, _, _, command, environment = remote_readiness(tmp_path)
    (control / "operation.json").write_text(json.dumps({
        "action": "start", "status": "pending", "stage": "Loading model and preparing GPU",
    }))
    write_executable(tmp_path / "podman", "raise SystemExit(1)")
    with (control / "operation.lock").open("w") as lock:
        if active:
            fcntl.flock(lock, fcntl.LOCK_EX)
        with subprocess.Popen(command, env=environment, text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            try:
                if active:
                    assert select.select([process.stderr], [], [], 3)[0]
                    assert process.stderr.readline().strip() == (
                        "COHERENCE_PI_CONNECTION_STAGE Loading model and preparing GPU"
                    )
                    assert process.poll() is None
                    fcntl.flock(lock, fcntl.LOCK_UN)
                out, err = process.communicate(timeout=3)
                assert process.returncode == 2
                assert not out
                assert "the authenticated Radiance backend is not running" in err
                assert ("COHERENCE_PI_CONNECTION_STAGE readiness" in err) is active
            finally:
                if process.poll() is None:
                    process.kill()


@pytest.mark.parametrize(("action", "stage", "matching"), [
    ("start", "Starting backend", True),
    ("stop", "Stopping backend", True),
    ("start", "Starting backend", False),
])
def test_remote_readiness_reports_only_the_observed_operation_failure(
    tmp_path, action, stage, matching
):
    control, container, runtime, command, environment = remote_readiness(tmp_path)
    present = tmp_path / "container-exists"
    present.touch()
    inspect = [{
        "State": {"Running": True},
        "Image": "image",
        "Name": container,
        "Args": [
            "--max-model-len", "100", "qwen-radiance-public-clean-" + runtime[:16],
            "--served-model-name", "model", "/cache/snapshots/data/data", "qwen_chat_fs",
            "--kv-cache-dtype", "fp8", "--speculative-config",
        ],
    }]
    write_executable(tmp_path / "podman", f"""
        import sys
        from pathlib import Path
        if sys.argv[1:3] == ['container', 'exists']:
            raise SystemExit(not Path({str(present)!r}).exists())
        print({json.dumps(inspect)!r})
        """)
    write_executable(tmp_path / "curl", "raise SystemExit(1)")
    operation_id = "a" * 32
    record = control / "operation.json"
    record.write_text(json.dumps({
        "id": operation_id, "action": action, "status": "pending", "stage": "Starting operation",
    }))
    with (control / "operation.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with subprocess.Popen(
            command, env=environment, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as process:
            try:
                assert select.select([process.stderr], [], [], 3)[0]
                assert process.stderr.readline().strip() == f"COHERENCE_PI_CONNECTION_STAGE {stage}"
                record.write_text(json.dumps({
                    "id": operation_id if matching else "b" * 32,
                    "action": action,
                    "status": "failed",
                    "stage": "Operation failed",
                    "error": "private diagnostic",
                }))
                fcntl.flock(lock, fcntl.LOCK_UN)
                present.unlink()
                _, errors = process.communicate(timeout=3)
                expected = f"backend_{action}_failed" if matching else "backend_stopped"
                assert process.returncode == 2
                assert supervisor.failure_kind(errors.encode()) == expected
                assert "private diagnostic" not in errors
            finally:
                if process.poll() is None:
                    process.kill()


def write_executable(path, body):
    path.write_text(f"#!{sys.executable}\n{dedent(body).lstrip()}")
    path.chmod(0o700)


def process_records(directory, name):
    return [json.loads(line) for line in (directory / name).read_text().splitlines()]


def prepare_supervisor(tmp_path, *, fail_warmup=False):
    tmp_path.chmod(0o700)
    environment = {
        **os.environ,
        "PATH": str(tmp_path) + os.pathsep + os.environ["PATH"],
        "COHERENCE_TEST_ROOT": str(tmp_path),
        "COHERENCE_TEST_MODEL": supervisor.MODEL,
    }
    if fail_warmup:
        (tmp_path / "fail-warmup").touch()
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]
    worker = tmp_path / "worker"
    write_executable(
        worker,
        r"""
        import json
        import os
        import sys
        import time
        from pathlib import Path

        root = Path(os.environ["COHERENCE_TEST_ROOT"])
        assert sys.argv[1] == "--supervised-backend-connection"
        lifecycle = root / "connection-lifecycle"
        previous = None
        while lifecycle.exists():
            try:
                stage = lifecycle.read_text()
            except FileNotFoundError:
                break
            if stage and stage != previous:
                print("COHERENCE_PI_CONNECTION_STAGE " + stage, flush=True)
                previous = stage
            time.sleep(0.02)
        print("COHERENCE_PI_CONNECTION_STAGE tunnel", flush=True)
        if sys.stdin.readline() != "ready\n":
            sys.exit(7)
        record = {
            "pid": os.getpid(), "parent": os.getppid(), "args": sys.argv[1:],
            "session": os.getsid(0), "group": os.getpgrp(),
        }
        with (root / "workers.jsonl").open("a") as log:
            log.write(json.dumps(record) + "\n")
        print("COHERENCE_PI_CONNECTION_STAGE warmup", flush=True)
        while (root / "hold-warmup").exists():
            time.sleep(0.02)
        if (root / "fail-warmup").exists():
            print("Radiance startup warmup failed", file=sys.stderr)
            sys.exit(1)
        """,
    )
    write_executable(
        tmp_path / "ssh",
        r"""
        import json
        import os
        import sys
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from pathlib import Path

        root = Path(os.environ["COHERENCE_TEST_ROOT"])
        model = os.environ["COHERENCE_TEST_MODEL"]

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                self.send_response(503 if (root / "unhealthy").exists() else 200)
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(json.dumps({"data": [{"id": model}]}).encode())

        args = sys.argv[1:]
        host, port, remote_host, remote_port = args[args.index("-L") + 1].split(":")
        assert (host, remote_host, remote_port, args[-1]) == (
            "127.0.0.1", "127.0.0.1", "8080", "synthetic-test"
        )
        with ThreadingHTTPServer((host, int(port)), Handler) as server:
            record = {
                "pid": os.getpid(), "parent": os.getppid(), "args": args,
                "session": os.getsid(0), "group": os.getpgrp(),
            }
            with (root / "tunnels.jsonl").open("a") as log:
                log.write(json.dumps(record) + "\n")
            server.serve_forever()
        """,
    )
    args = SimpleNamespace(
        state=tmp_path / "status.json",
        launcher=worker,
        remote="synthetic-test",
        local_port=port,
        remote_port=8080,
        log_directory=tmp_path,
        context_window=None,
    )
    return args, environment


@contextmanager
def run_supervisor(tmp_path, *, fail_warmup=False):
    args, environment = prepare_supervisor(tmp_path, fail_warmup=fail_warmup)
    process = subprocess.Popen(
        [
            sys.executable,
            str(ROOT / "scripts/pi-radiance-connection"),
            "--state",
            str(args.state),
            "--parent-pid",
            str(os.getpid()),
            "--launcher",
            str(args.launcher),
            "--remote",
            args.remote,
            "--local-port",
            str(args.local_port),
            "--log-directory",
            str(args.log_directory),
        ],
        env=environment,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )

    def wait_state(expected, **fields):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if process.poll() is not None:
                pytest.fail(f"supervisor exited: {process.stderr.read().decode()}")
            try:
                record = json.loads(args.state.read_text())
            except FileNotFoundError:
                record = {}
            if (
                record.get("state") == expected
                and all(record.get(key) == value for key, value in fields.items())
                and (
                    expected != "ready" or record.get("last_ready_at_unix_ms", 0)
                    >= record["attempt_started_at_unix_ms"]
                )
            ):
                return record
            time.sleep(0.05)
        pytest.fail(f"supervisor did not publish {expected} with {fields}: {record}")

    try:
        yield process, wait_state
    finally:
        process.terminate()
        process.wait(timeout=8)
        process.stderr.close()


def test_supervisor_publishes_controller_stages_while_connecting(tmp_path):
    lifecycle = tmp_path / "connection-lifecycle"
    lifecycle.write_text("Loading model and preparing GPU")
    with run_supervisor(tmp_path) as (_, wait_state):
        wait_state("checking", stage="Loading model and preparing GPU")
        lifecycle.write_text("Flushing snapshot tails (2/5)")
        wait_state("checking", stage="Flushing snapshot tails (2/5)")
        lifecycle.unlink()
        wait_state("ready")


def test_unready_api_keeps_tunnel_and_reauthenticates_after_recovery(tmp_path):
    with run_supervisor(tmp_path) as (process, wait_state):
        initial = wait_state("ready")
        assert initial["connection_attempt"] == 1
        assert initial["attempt_started_at_unix_ms"] <= initial["last_ready_at_unix_ms"]
        assert "next_retry_at_unix_ms" not in initial
        worker, = process_records(tmp_path, "workers.jsonl")
        tunnel, = process_records(tmp_path, "tunnels.jsonl")
        assert worker["parent"] == tunnel["parent"] == process.pid
        assert supervisor.process_start(worker["pid"]) is None
        tunnel_pid = tunnel["pid"]
        tunnel_start = supervisor.process_start(tunnel_pid)
        assert tunnel_start
        assert {"-N", "-T", "ControlPath=none", "ExitOnForwardFailure=yes"} <= set(tunnel["args"])
        assert supervisor.owns_listener(tunnel_pid, initial["local_port"])

        health_flag = tmp_path / "unhealthy"
        health_flag.touch()
        unavailable = wait_state("offline", failure_kind="health_failed")
        assert (
            unavailable["last_failure_at_unix_ms"] >= initial["last_ready_at_unix_ms"]
        )
        assert unavailable["last_ready_at_unix_ms"] >= initial["last_ready_at_unix_ms"]
        assert "next_retry_at_unix_ms" not in unavailable
        assert supervisor.process_start(tunnel_pid) == tunnel_start
        warmup_flag = tmp_path / "hold-warmup"
        warmup_flag.touch()
        health_flag.unlink()
        checking = wait_state("checking", stage="Warm backend kernels", connection_attempt=2)
        assert checking["last_ready_at_unix_ms"] == unavailable["last_ready_at_unix_ms"]
        previous, replacement = process_records(tmp_path, "workers.jsonl")
        assert previous == worker
        assert "--reuse-existing" in replacement["args"]
        assert supervisor.process_start(tunnel_pid) == tunnel_start
        warmup_flag.unlink()

        recovered = wait_state("ready", connection_attempt=2)
        assert (
            recovered["last_ready_at_unix_ms"] >= unavailable["last_failure_at_unix_ms"]
        )
        assert supervisor.process_start(tunnel_pid) == tunnel_start
        assert supervisor.process_start(replacement["pid"]) is None
        assert process_records(tmp_path, "tunnels.jsonl") == [tunnel]
    assert supervisor.process_start(tunnel_pid) != tunnel_start


def test_exited_ssh_reauthenticates_and_reconnects(tmp_path):
    with run_supervisor(tmp_path) as (process, wait_state):
        wait_state("ready", connection_attempt=1)
        first, = process_records(tmp_path, "tunnels.jsonl")
        os.kill(first["pid"], signal.SIGTERM)

        unavailable = wait_state("offline", failure_kind="tunnel_failed")
        assert "next_retry_at_unix_ms" in unavailable
        wait_state("ready", connection_attempt=2)

        previous, replacement = process_records(tmp_path, "tunnels.jsonl")
        assert previous == first
        assert replacement["pid"] != first["pid"]
        assert replacement["parent"] == process.pid
        workers = process_records(tmp_path, "workers.jsonl")
        assert len(workers) == 2
        assert all(supervisor.process_start(worker["pid"]) is None for worker in workers)
    assert supervisor.process_start(replacement["pid"]) is None


def test_failed_warmup_does_not_publish_ready(tmp_path):
    with run_supervisor(tmp_path, fail_warmup=True) as (_, wait_state):
        unavailable = wait_state("offline", failure_kind="warmup_failed")
        assert "last_ready_at_unix_ms" not in unavailable
        tunnel, = process_records(tmp_path, "tunnels.jsonl")
        worker, = process_records(tmp_path, "workers.jsonl")
    assert supervisor.process_start(tunnel["pid"]) is None
    assert supervisor.process_start(worker["pid"]) is None


def test_embedded_connection_hands_off_foreground_only_during_autostart(tmp_path, monkeypatch):
    args, environment = prepare_supervisor(tmp_path)
    for key in ("PATH", "COHERENCE_TEST_ROOT", "COHERENCE_TEST_MODEL"):
        monkeypatch.setenv(key, environment[key])
    args.allow_start = True
    foreground = []
    connection = supervisor.Connection(args, foreground=foreground.append)

    def wait_ready(attempt):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            connection.step(timeout=0.05)
            if connection.record["state"] == "ready" and connection.record["connection_attempt"] == attempt:
                return
        pytest.fail(f"embedded connection did not publish readiness: {connection.record}")

    try:
        assert json.loads(args.state.read_text())["connection_attempt"] == 0
        wait_ready(1)
        worker, = process_records(tmp_path, "workers.jsonl")
        tunnel, = process_records(tmp_path, "tunnels.jsonl")
        startup_handoffs = [worker["pid"], tunnel["pid"], worker["pid"], None]
        assert foreground == startup_handoffs
        assert "--reuse-existing" not in worker["args"]
        assert "BatchMode=yes" not in tunnel["args"]
        for child in (worker, tunnel):
            assert child["session"] == os.getsid(0)
            assert child["group"] == child["pid"]

        connection.allow_start = False
        os.kill(tunnel["pid"], signal.SIGTERM)
        wait_ready(2)
        _, worker = process_records(tmp_path, "workers.jsonl")
        _, tunnel = process_records(tmp_path, "tunnels.jsonl")
        assert foreground == startup_handoffs
        assert "--reuse-existing" in worker["args"]
        assert "BatchMode=yes" in tunnel["args"]
        for child in (worker, tunnel):
            assert child["session"] == child["group"] == child["pid"]
    finally:
        connection.close()
    connection.close()
    assert json.loads(args.state.read_text())["state"] == "offline"
    assert supervisor.process_start(tunnel["pid"]) is None
