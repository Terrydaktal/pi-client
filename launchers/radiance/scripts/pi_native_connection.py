"""Maintain a managed Radiance connection inside the Pi supervisor."""

import fcntl
import http.client
import json
import os
import re
import select
import signal
import socket
import stat
import subprocess
import tempfile
import time
from contextlib import contextmanager, suppress
from pathlib import Path
from urllib.parse import urlencode

from pi_model_backend import (
    DEFERRED,
    GPU_BUSY,
    INVOCATION_ID,
    load_profiles,
    remote_command,
)

HOST = "ai"
STATE = "COHERENCE_QWEN4_CONNECTION_STATE "
READY = "COHERENCE_QWEN4_CONNECTION_READY"
BACKEND_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
POLL_INTERVAL = 0.2


class ConnectionFailure(RuntimeError):
    """The worker could not establish or maintain the authenticated connection."""


class Released(Exception):
    """Pi released the connection or its supervisor is stopping."""


class ProbeSocket(socket.socket):
    """Apply one deadline across an HTTP probe, including incremental reads."""

    def __init__(self):
        super().__init__(socket.AF_INET, socket.SOCK_STREAM)
        self.deadline = time.monotonic() + 2

    def set_remaining_timeout(self):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("readiness probe timed out")
        self.settimeout(remaining)

    def recv_into(self, buffer, *args):
        self.set_remaining_timeout()
        return super().recv_into(buffer, *args)


def json_value(data):
    try:
        return json.loads(data)
    except (ValueError, RecursionError):
        return None


def object_value(value):
    return value if isinstance(value, dict) else {}


def invocation_id(value):
    return isinstance(value, str) and INVOCATION_ID.fullmatch(value) is not None


@contextmanager
def connection_lock(path):
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid():
            raise ConnectionFailure(f"invalid connection lock {path}")
        yield descriptor
    finally:
        os.close(descriptor)


class NativeConnection:
    def __init__(self, request, reader, writer, stopping, models_file):
        self.backend = request["backend"]
        self.reuse_existing = request["reuseExisting"]
        self.start_if_idle = request["startIfIdle"]
        self.reader = reader
        self.writer = writer
        self.stopping = stopping
        self.models_file = models_file
        self.hold = None
        self.shared_socket = None
        self.active_invocation = ""
        self.restore_backend = ""
        self.pending = bytearray()

    def _send(self, line):
        try:
            self.writer.write(line + "\n")
            self.writer.flush()
        except (BrokenPipeError, ConnectionResetError):
            raise Released from None

    def _state(self, state, reason):
        if self.start_if_idle:
            self._send(
                STATE
                + json.dumps({"state": state, "reason": reason}, separators=(",", ":"))
            )

    def _check_stopping(self):
        if self.stopping.is_set():
            raise Released

    def _acquire(self, descriptor, operation, *, cleaning=False):
        stopping_deadline = None
        while True:
            if self.stopping.is_set():
                if not cleaning:
                    raise Released
                if stopping_deadline is None:
                    stopping_deadline = time.monotonic() + 2
            try:
                fcntl.flock(descriptor, operation | fcntl.LOCK_NB)
                return True
            except BlockingIOError:
                if stopping_deadline is not None:
                    if time.monotonic() >= stopping_deadline:
                        return False
                    time.sleep(POLL_INTERVAL)
                else:
                    self.stopping.wait(POLL_INTERVAL)

    def _command(self, *argv, timeout=20, program=None, cleaning=False, capture=True):
        if not cleaning:
            self._check_stopping()
        output_target = subprocess.PIPE if capture else subprocess.DEVNULL
        with subprocess.Popen(
            argv,
            stdin=subprocess.PIPE if program is not None else subprocess.DEVNULL,
            stdout=output_target,
            stderr=output_target,
            text=True,
            errors="replace",
            start_new_session=True,
        ) as child:
            deadline = time.monotonic() + timeout
            shutting_down = False
            try:
                while True:
                    now = time.monotonic()
                    if self.stopping.is_set() and not shutting_down:
                        if not cleaning:
                            raise Released
                        # A remote restoration ignores SIGHUP once it starts.
                        deadline = min(deadline, now + 5)
                        shutting_down = True
                    remaining = deadline - now
                    if remaining <= 0:
                        raise ConnectionFailure(f"SSH command to {HOST} timed out")
                    try:
                        output, detail = child.communicate(
                            program, timeout=min(POLL_INTERVAL, remaining)
                        )
                    except subprocess.TimeoutExpired:
                        program = (
                            None  # communicate retains the original stdin on a retry.
                        )
                    else:
                        return subprocess.CompletedProcess(
                            argv, child.returncode, output, detail
                        )
            finally:
                if child.poll() is None:
                    with suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)

    def _control(self, command, **options):
        return self._command("ssh", *self.ssh_options, "-O", command, HOST, **options)

    def _remote(self, *command):
        return self._command(
            "ssh", *self.ssh_options, "-o", "ProxyCommand=false", HOST, *command
        )

    def _setup_transport(self):
        if self.shared_socket is not None:
            if self._control("check").returncode:
                raise ConnectionFailure("aimgr desktop tunnel is offline")
            return
        if self._control("check").returncode:
            port = 18000 if self.backend == "qwen4" else self.profile["port"]
            forward = f"127.0.0.1:{self.profile['localPort']}:127.0.0.1:{port}"
            result = self._command(
                "ssh",
                *self.ssh_options,
                "-fNM",
                "-o",
                "ControlPersist=30",
                "-o",
                "ExitOnForwardFailure=yes",
                "-L",
                forward,
                HOST,
                capture=False,
            )
            if result.returncode:
                raise ConnectionFailure(
                    f"cannot establish SSH forward to {HOST} ({forward})"
                )
        # Each Pi holds one channel open so the shared master persists while Pi is idle.
        self._check_stopping()
        self.hold = subprocess.Popen(
            ["ssh", *self.ssh_options, "-o", "ProxyCommand=false", HOST, "cat"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
            start_new_session=True,
        )
        try:
            self.hold.stdin.write(b"ready\n")
        except BrokenPipeError:
            raise ConnectionFailure("SSH session failed during setup") from None
        poller = select.poll()
        poller.register(self.hold.stdout, select.POLLIN)
        deadline = time.monotonic() + 10
        reply = bytearray()
        while time.monotonic() < deadline:
            self._check_stopping()
            if poller.poll(int(POLL_INTERVAL * 1000)):
                data = os.read(self.hold.stdout.fileno(), 32)
                reply.extend(data)
                if reply == b"ready\n":
                    return
                if not data or not b"ready\n".startswith(reply):
                    break
        raise ConnectionFailure("SSH session failed during setup")

    def _controller(self, backend, *, if_free, use_control_socket, cleaning=False):
        argv, program, timeout = remote_command(
            backend,
            host=HOST,
            start_service=self.profiles[backend]["adapter"] == "systemd-fleet",
            if_free=if_free,
            control_socket=self.socket if use_control_socket else None,
            profiles=self.profiles,
        )
        return self._command(*argv, program=program, timeout=timeout, cleaning=cleaning)

    def _prepare_backend(self):
        if self.reuse_existing:
            if self._remote(
                "systemctl", "--user", "is-active", "--quiet", self.profile["unit"]
            ).returncode:
                raise ConnectionFailure(f"{self.profile['label']} is offline on {HOST}")
            return 0

        self._state("starting", "checking-gpu")
        result = self._controller(
            self.backend, if_free=self.start_if_idle, use_control_socket=True
        )
        report = object_value(json_value(result.stdout))
        if self.start_if_idle and result.returncode in (DEFERRED, GPU_BUSY):
            reason = report.get("reason")
            if (
                report.get("target") != self.backend
                or report.get("state") != "busy"
                or not isinstance(reason, str)
                or not re.fullmatch(r"[a-z0-9-]+", reason)
            ):
                raise ConnectionFailure(f"invalid {self.profile['label']} busy receipt")
            self._state("busy", reason)
            return DEFERRED
        if result.returncode:
            action = "safely start" if self.start_if_idle else "hand the GPU over to"
            detail = result.stderr.strip()
            raise ConnectionFailure(
                f"could not {action} {self.profile['label']}"
                + (f"\n{detail}" if detail else "")
            )
        invocation = report.get("invocation_id")
        active = report.get("active_invocation_id")
        if (
            report.get("target") != self.backend
            or (invocation not in (None, "") and not invocation_id(invocation))
            or (active not in (None, "") and not invocation_id(active))
            or (
                self.start_if_idle and (report.get("state") != "starting" or not active)
            )
        ):
            raise ConnectionFailure(f"invalid {self.profile['label']} startup receipt")
        self.active_invocation = active or invocation or ""
        if self.start_if_idle and invocation and invocation != active:
            raise ConnectionFailure(
                f"{self.profile['label']} startup invocation changed"
            )
        if not self.start_if_idle:
            previous = report.get("previous_backend")
            if previous not in (None, ""):
                if not isinstance(previous, str) or previous not in self.profiles:
                    raise ConnectionFailure(
                        f"invalid {self.profile['label']} previous backend receipt"
                    )
                self.restore_backend = previous
        if invocation:
            descriptor, temporary = tempfile.mkstemp(
                prefix=".invocation-", dir=self.directory
            )
            try:
                with os.fdopen(descriptor, "w") as stream:
                    stream.write(invocation + "\n")
                os.replace(temporary, self.ownership)
            finally:
                Path(temporary).unlink(missing_ok=True)
        self._state("starting", "waiting-for-api")
        return 0

    def _http(self, path, limit=0):
        # Probe the profile's loopback listener directly, without redirects or proxies.
        self._check_stopping()
        port = self.profile["localPort"]
        connection = http.client.HTTPConnection("127.0.0.1", port)
        try:
            with ProbeSocket() as transport:
                transport.set_remaining_timeout()
                transport.connect(("127.0.0.1", port))
                transport.set_remaining_timeout()
                connection.sock = transport
                connection.request("GET", path)
                with connection.getresponse() as response:
                    body = response.read(limit + 1) if limit else b""
                    if len(body) <= limit:
                        return response.status, body
        except (OSError, http.client.HTTPException):
            pass
        finally:
            connection.close()
        return 0, b""

    def _api_ready(self):
        if self.backend == "qwen4":
            status, body = self._http("/v1/chat/health?" + self.model_query, 65536)
            if 200 <= status < 300:
                return True
        else:
            status, _ = self._http("/health")
            if 200 <= status < 300:
                return True
            status, body = self._http("/health?" + self.model_query, 65536)
        data = object_value(json_value(body))
        return (
            status == 503
            and data.get("model") == self.profile["model"]
            and data.get("status") in ("cold", "parked")
        )

    def _unit_property(self, name):
        result = self._remote(
            "systemctl",
            "--user",
            "show",
            f"--property={name}",
            "--value",
            self.profile["unit"],
        )
        if result.returncode:
            raise ConnectionFailure("lost SSH connection during startup")
        return result.stdout.rstrip("\n")

    def _attested_worker(self):
        invocation = self._unit_property("InvocationID")
        if (
            not invocation_id(invocation)
            or self.active_invocation
            and invocation != self.active_invocation
        ):
            return False
        container = self.profile["container"]
        result = self._remote("podman", "container", "inspect", container)
        inspection = json_value(result.stdout)
        if (
            result.returncode
            or not isinstance(inspection, list)
            or len(inspection) != 1
        ):
            return False
        data = object_value(inspection[0])
        image = data.get("Image")
        if (
            not isinstance(image, str)
            or image.removeprefix("sha256:") != self.profile["image"]
            or object_value(data.get("State")).get("Running") is not True
        ):
            return False
        mounts = data.get("Mounts")
        if not isinstance(mounts, list):
            return False
        release = self.profile["release"]
        for area, name, destination in (
            ("runtime", "radiance", "/opt/radiance/bin/radiance"),
            ("services", "radiance.yaml", "/etc/radiance.yaml"),
        ):
            suffix = f"/{container}/releases/{release}/{name}"
            expected = f"/mnt/ai-nvme/llm/qwen/{area}/qwen4/releases/{release}/{name}"
            canonical = (
                f"/mnt/ai-nvme/llm/chat/engines/radiance-native/qwen4-r9700/releases/{release}/{name}"
                if area == "runtime" else expected.replace("/llm/qwen/services/qwen4/", "/llm/chat/deployments/qwen4-35b-a3b/services/")
            )
            previous = canonical.replace("/chat/engines/", "/engines/").replace(
                "/chat/deployments/qwen4-35b-a3b/services/", "/chat/services/qwen4/"
            )
            promoted = canonical.replace("/llm/chat/", "/chat/")
            if not any(
                isinstance(mount, dict)
                and mount.get("Destination") == destination
                and isinstance(source := mount.get("Source"), str)
                and (source in (expected, promoted, canonical, previous) if container == "qwen4-radiance" else source.endswith(suffix))
                and mount.get("RW") is False
                for mount in mounts
            ):
                return False
        return self._unit_property("InvocationID") == invocation

    def _check_hold(self):
        self._check_stopping()
        if self.shared_socket is not None:
            if self.desktop.poll() is not None or not self.socket.is_socket() or self.socket.stat().st_ino != self.shared_socket:
                raise ConnectionFailure("aimgr desktop tunnel changed")
            return
        if self.hold.poll() is not None:
            raise ConnectionFailure(
                f"SSH connection to {self.profile['label']} was lost"
            )

    def _await_release(self, timeout=None):
        deadline = time.monotonic() + timeout if timeout is not None else None
        poller = select.poll()
        poller.register(self.reader, select.POLLIN)
        while True:
            self._check_hold()
            remaining = (
                deadline - time.monotonic() if deadline is not None else POLL_INTERVAL
            )
            if remaining <= 0:
                return
            if not poller.poll(int(1000 * min(POLL_INTERVAL, remaining))):
                continue
            try:
                data = self.reader.recv(64)
            except ConnectionResetError:
                data = b""
            if not data:
                raise Released
            self.pending.extend(data)
            while b"\n" in self.pending:
                line, _, self.pending = self.pending.partition(b"\n")
                if line == b"keep-backend":
                    self.restore_backend = ""
                    raise Released
            if len(self.pending) > 64:
                raise ConnectionFailure("invalid connection release message")

    def _await_ready(self):
        deadline = time.monotonic() + 240
        while True:
            self._check_hold()
            status, body = (
                self._http("/v1/chat/models?" + self.model_query if self.backend == "qwen4" else "/v1/models", 65536)
                if self._api_ready() else (0, b"")
            )
            if 200 <= status < 300:
                break
            service = self._unit_property("ActiveState")
            if service not in ("active", "activating", "reloading"):
                raise ConnectionFailure(
                    f"{self.profile['unit']} entered state {service} on {HOST}"
                )
            if time.monotonic() >= deadline:
                raise ConnectionFailure(
                    f"timed out waiting for {self.profile['model']} at {self.api}"
                )
            self._await_release(1)

        models = object_value(json_value(body)).get("data")
        model = (
            object_value(models[0])
            if isinstance(models, list) and len(models) == 1
            else {}
        )
        if (
            model.get("id") != self.profile["model"]
            or model.get("max_model_len") != self.profile["contextWindow"]
        ):
            raise ConnectionFailure(
                f"endpoint does not advertise {self.profile['model']} with {self.profile['contextWindow']} context tokens"
            )
        status, body = self._http("/v1/chat/scheduling?" + self.model_query, 4096)
        if not 200 <= status < 300:
            raise ConnectionFailure(f"cannot read {self.profile['label']} capabilities")
        capabilities = object_value(json_value(body))
        priority = capabilities.get("max_priority")
        if (
            capabilities.get("schema") != "urn:qwen-r9700:chat-scheduling:v1"
            or isinstance(priority, bool)
            or priority not in (1, 2)
            or capabilities.get("tool_grace_seconds") != 2
        ):
            raise ConnectionFailure(
                f"cannot confirm {self.profile['label']} answer scheduling"
            )
        if not self._attested_worker():
            raise ConnectionFailure(
                f"cannot confirm the {self.profile['label']} release and service invocation on {HOST}"
            )
        self._check_hold()

    def _cleanup(self, setup, clients):
        try:
            if self._acquire(setup, fcntl.LOCK_EX, cleaning=True):
                try:
                    if not self.reuse_existing and self.active_invocation:
                        with suppress(FileNotFoundError):
                            with self.ownership.open() as stream:
                                owned = stream.read(64).rstrip("\n")
                            if owned == self.active_invocation:
                                self.ownership.unlink()
                finally:
                    fcntl.flock(clients, fcntl.LOCK_UN)
                    try:
                        fcntl.flock(clients, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        pass  # A different Pi still depends on the shared master.
                    else:
                        if self.shared_socket is None:
                            with suppress(OSError, ConnectionFailure):
                                self._control("exit", timeout=3, cleaning=True)
                    fcntl.flock(setup, fcntl.LOCK_UN)
        finally:
            if self.hold is not None:
                with self.hold:
                    self.hold.terminate()
                    try:
                        self.hold.wait(timeout=1)
                    except subprocess.TimeoutExpired:
                        self.hold.kill()
            fcntl.flock(clients, fcntl.LOCK_UN)
            if self.restore_backend:
                result = self._controller(
                    self.restore_backend,
                    if_free=True,
                    use_control_socket=False,
                    cleaning=True,
                )
                if result.returncode:
                    raise ConnectionFailure(
                        f"could not restore {self.restore_backend} after {self.profile['label']} failed to start"
                    )

    def run(self):
        if not isinstance(self.backend, str) or not BACKEND_ID.fullmatch(self.backend):
            raise ConnectionFailure("invalid backend ID")
        if self.reuse_existing and self.start_if_idle:
            raise ConnectionFailure("conflicting managed connection options")
        self.profiles = load_profiles()
        self.profile = self.profiles.get(self.backend, {})
        if (
            self.profile.get("adapter") != "systemd-fleet"
            or not {"release", "contextWindow"} <= self.profile.keys()
        ):
            raise ConnectionFailure(f"no managed service profile for {self.backend}")
        self.api = f"http://127.0.0.1:{self.profile['localPort']}"
        self.model_query = urlencode({"model": self.profile["model"]})
        runtime = Path(os.environ.get("XDG_RUNTIME_DIR") or "/tmp")
        self.directory = runtime / f"pi-{self.backend}-radiance-{os.getuid()}"
        self.socket = self.directory / "ssh"
        self.ownership = self.directory / "invocation"
        self.ssh_options = [
            "-S",
            str(self.socket),
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=6",
            "-o",
            "ServerAliveInterval=5",
            "-o",
            "ServerAliveCountMax=2",
        ]
        if self.start_if_idle:
            self.ssh_options.extend(("-o", "StrictHostKeyChecking=yes"))
        self._state("starting", "connecting")

        models_file = self.models_file
        if models_file is None:
            models_file = (
                Path(os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi/agent")
                / "models.json"
            )
        try:
            config = object_value(json_value(models_file.read_bytes()))
        except OSError as error:
            raise ConnectionFailure(
                f"cannot read Pi model configuration {models_file}: {error.strerror}"
            ) from error
        provider = object_value(
            object_value(config.get("providers")).get(self.profile["provider"])
        )
        if self.backend == "qwen4" and provider.get("baseUrl") == "http://127.0.0.1:18000/v1":
            self.socket = runtime / "aimgr-tunnel/ssh"
            metadata = self.socket.lstat()
            if not stat.S_ISSOCK(metadata.st_mode) or metadata.st_uid != os.getuid():
                raise ConnectionFailure("Unsafe desktop tunnel socket")
            from pi_radiance_connection import SharedTunnel
            self.desktop = SharedTunnel(self.socket)
            self.shared_socket = metadata.st_ino
            self.ssh_options[1] = str(self.socket)
            self.profile = {**self.profile, "localPort": 18000}
            self.api = "http://127.0.0.1:18000"
        models = provider.get("models")
        if (
            provider.get("baseUrl") != self.api + "/v1"
            or not isinstance(models, list)
            or not any(
                isinstance(model, dict)
                and model.get("id") == self.profile["model"]
                and model.get("contextWindow") == self.profile["contextWindow"]
                for model in models
            )
        ):
            raise ConnectionFailure(
                f"configure {self.profile['provider']}/{self.profile['model']} at {self.api}/v1 in {models_file}"
            )
        self.directory.mkdir(mode=0o700, exist_ok=True)
        metadata = self.directory.lstat()
        if (
            not stat.S_ISDIR(metadata.st_mode)
            or metadata.st_uid != os.getuid()
            or stat.S_IMODE(metadata.st_mode) != 0o700
        ):
            raise ConnectionFailure(
                f"invalid private runtime directory {self.directory}"
            )

        with (
            connection_lock(self.directory / "setup.lock") as setup,
            connection_lock(self.directory / "clients.lock") as clients,
        ):
            self._acquire(setup, fcntl.LOCK_EX)
            self._acquire(clients, fcntl.LOCK_SH)
            failure = None
            try:
                self._setup_transport()
                result = self._prepare_backend()
                if result:
                    return result
                fcntl.flock(setup, fcntl.LOCK_UN)
                self._await_ready()
                self.restore_backend = ""
                self._state("ready", "api-ready")
                self._send(READY)
                self._await_release()
            except (Released, ConnectionFailure, OSError, ValueError) as error:
                failure = error
                raise
            finally:
                try:
                    self._cleanup(setup, clients)
                except (ConnectionFailure, OSError, ValueError) as error:
                    if failure is None or isinstance(failure, Released):
                        raise
                    raise ConnectionFailure(f"{failure}\n{error}") from failure
        return 0


def serve_connection(request, reader, writer, stopping, *, models_file=None):
    """Run one Pi connection until the peer releases it or the transport fails."""
    connection = NativeConnection(request, reader, writer, stopping, models_file)
    try:
        return connection.run()
    except Released:
        return 0
    except (ConnectionFailure, OSError, ValueError) as error:
        with suppress(Released):
            connection._state("failed", "startup-failed")
        if isinstance(error, ConnectionFailure):
            raise
        raise ConnectionFailure(str(error)) from error
