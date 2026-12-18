import importlib.util
import json
import subprocess
import sys
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest

from qwen_r9700_lab import radiance_backend

SOURCE = Path(__file__).resolve().parents[1] / "scripts/pi_model_backend.py"
SPEC = importlib.util.spec_from_file_location("pi_model_backend", SOURCE)
client = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(client)
SPEC = importlib.util.spec_from_file_location("chat_backend", Path(radiance_backend.__file__).resolve().parents[2] / "workers/chat_backend.py")
handoff = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(handoff)


PROFILES = radiance_backend.pi_backend_profiles(client.ROOT)["backends"]


def service_state(state="inactive", invocation="a" * 32):
    return {"ActiveState": state, "LoadState": "loaded", "Restart": "no", "InvocationID": invocation}


@pytest.fixture
def backends(tmp_path, monkeypatch):
    controller = Mock()
    controller.service_state.return_value = None
    controller.inspect.return_value = None
    controller.ready.return_value = True
    controller.signal_sent.return_value = False
    controller.launch_process = None
    backend = SimpleNamespace(
        LEGACY_ADAPTER=radiance_backend.LEGACY_ADAPTER,
        Controller=Mock(return_value=controller),
        gpu_model_lock=Mock(return_value=nullcontext(tmp_path)),
        managed_service_state=Mock(return_value=service_state()),
        resource_number=Mock(return_value=0),
    )
    monkeypatch.setattr(handoff.FleetBackend, "identity", Mock(return_value=None))
    adapters = handoff.adapters_for(backend, controller, PROFILES)
    return backend, controller, adapters


def test_qwen38_uses_the_legacy_controller_fence(tmp_path, monkeypatch, backends):
    _, controller, adapters = backends
    row = {"Id": "a" * 64, "State": {"Running": True}}
    controller.inspect.return_value = row
    controller.begin_shutdown.side_effect = RuntimeError("Qwen3.8 has an outstanding answer")
    adapter = adapters["qwen38"]
    wait = Mock()
    monkeypatch.setattr(handoff, "wait_for", wait)

    with pytest.raises(RuntimeError, match="outstanding answer"):
        adapter.stop(tmp_path, handoff.BackendState("a" * 64))

    controller.begin_shutdown.assert_called_once()
    assert controller.begin_shutdown.call_args.args[0] == row
    wait.assert_not_called()


def test_qwen4_appears_between_inspect_and_exists_during_start(tmp_path, monkeypatch):
    profile = PROFILES["qwen4"]
    service = service_state("active")
    monkeypatch.setattr(radiance_backend, "managed_service_state", lambda *_: service)
    adapter = handoff.FleetBackend("qwen4", profile, radiance_backend)
    running = SimpleNamespace(returncode=0, stdout=f"{'b' * 64} {profile['image']} true")
    ok = SimpleNamespace(returncode=0)
    run = Mock(side_effect=[
        ok,  # systemctl start
        SimpleNamespace(returncode=125), ok,  # inspect missed creation, exists now sees it
        running, running, running,  # before HTTP, next poll, final identity check
    ])
    monkeypatch.setattr(handoff.subprocess, "run", run)
    monkeypatch.setattr(handoff.time, "sleep", Mock())
    adapter.request = Mock(side_effect=[
        ConnectionRefusedError(),  # the process has yet to bind its port
        b"OK",
        json.dumps({"data": [{"id": profile["model"], "max_model_len": profile["contextWindow"]}]}),
        json.dumps({
            "schema": "urn:qwen-r9700:chat-scheduling:v1", "max_priority": 2, "tool_grace_seconds": 2,
        }),
    ])
    assert adapter.start(tmp_path) == service["InvocationID"]
    assert [args.args[0][2] for args in run.call_args_list] == [
        "start", "inspect", "exists", "inspect", "inspect", "inspect",
    ]
    assert adapter.request.call_count == 4


def test_qwen4_rechecks_pinned_image_after_inspection_race(monkeypatch):
    adapter = handoff.FleetBackend("qwen4", PROFILES["qwen4"], radiance_backend)
    run = Mock(side_effect=[
        SimpleNamespace(returncode=125),
        SimpleNamespace(returncode=0),
        SimpleNamespace(returncode=0, stdout=f"{'a' * 64} {'0' * 64} true"),
    ])
    monkeypatch.setattr(handoff.subprocess, "run", run)
    with pytest.raises(RuntimeError, match="differs from the pinned deployment"):
        adapter.identity()


def test_qwen4_pending_shutdown_is_never_signalled_twice(tmp_path, monkeypatch, backends):
    backend, _, adapters = backends
    service = service_state("active")
    backend.managed_service_state.return_value = service
    command = Mock(return_value=SimpleNamespace(returncode=0))
    adapter = adapters["qwen4"]
    idle = Mock()
    adapter.identity.return_value = "b" * 64
    monkeypatch.setattr(handoff, "command", command)
    monkeypatch.setattr(adapter, "idle", idle)
    admission = Mock()
    monkeypatch.setattr(adapter, "set_admission", admission)
    monkeypatch.setattr(handoff, "STOP_SECONDS", 0)

    for _ in range(2):
        with pytest.raises(TimeoutError, match="still draining"):
            adapter.stop(tmp_path, handoff.BackendState("b" * 64, service))

    assert idle.call_count == 1
    admission.assert_called_once_with(service["InvocationID"], admit=False)
    assert command.call_args_list == [
        call("podman", "kill", "--signal", "TERM", "b" * 64, timeout=10)
    ]


def test_qwen4_refuses_handoff_if_work_arrives_between_idle_and_admission_fence(tmp_path, monkeypatch, backends):
    backend, _, adapters = backends
    adapter = adapters["qwen4"]
    adapter.identity.return_value = "b" * 64
    service = service_state("active")
    backend.managed_service_state.return_value = service
    monkeypatch.setattr(adapter, "idle", Mock())
    signal = Mock()
    monkeypatch.setattr(handoff, "signal_once", signal)
    admission = Mock(side_effect=[RuntimeError("outstanding answer"), None])
    monkeypatch.setattr(adapter, "set_admission", admission)
    with pytest.raises(RuntimeError, match="outstanding answer"):
        adapter.stop(tmp_path, handoff.BackendState("b" * 64, service))
    assert admission.call_args_list == [call(service["InvocationID"], admit=False), call(service["InvocationID"], admit=True)]
    signal.assert_not_called()


def test_target_start_failure_restores_previous_model(tmp_path, monkeypatch, backends):
    backend, controller, adapters = backends
    controller.inspect.return_value = {"Id": "a" * 64, "State": {"Running": True}}
    legacy, fleet = adapters.values()

    def stopped(*_):
        controller.inspect.return_value = None

    stop = Mock(side_effect=stopped)
    restore = Mock()
    monkeypatch.setattr(legacy, "stop", stop)
    monkeypatch.setattr(handoff, "wait_for_gpu", Mock())
    monkeypatch.setattr(fleet, "start", Mock(side_effect=RuntimeError("start failed")))
    monkeypatch.setattr(legacy, "start", restore)

    with pytest.raises(RuntimeError, match=r"start failed\. Restored Qwen3\.8"):
        handoff.handoff(backend, tmp_path, adapters, "qwen4", True)

    stop.assert_called_once_with(tmp_path, handoff.BackendState("a" * 64))
    restore.assert_called_once_with(tmp_path)


@pytest.mark.parametrize(("target", "qwen38", "qwen4", "used", "reason", "code"), [
    ("qwen4", True, "inactive", 0, "qwen38-active", 75),
    ("qwen38", False, "active", 0, "qwen4-active", 75),
    ("qwen38", False, "deactivating", 0, "backend-transition", 75),
    ("qwen4", False, "inactive", 2 * 1024**3, "gpu-busy", 76),
])
def test_if_free_refuses_occupied_gpu_without_mutating_either_backend(
    tmp_path, monkeypatch, backends, target, qwen38, qwen4, used, reason, code
):
    backend, controller, adapters = backends
    backend.managed_service_state.return_value = service_state(qwen4)
    backend.resource_number.return_value = used
    if qwen38:
        controller.inspect.return_value = {"Id": "a" * 64, "State": {"Running": True}}
    for adapter in adapters.values():
        for action in ("start", "stop"):
            monkeypatch.setattr(adapter, action, Mock(side_effect=AssertionError(f"unexpected {action}")))
    monkeypatch.setattr(handoff, "wait_for_gpu", Mock(side_effect=AssertionError("unexpected wait")))

    with pytest.raises(handoff.StartupDeferred) as error:
        handoff.handoff(backend, tmp_path, adapters, target, target == "qwen4", if_free=True)

    assert (error.value.reason, error.value.status) == (reason, code)


@pytest.mark.parametrize("already_started", [False, True])
def test_qwen4_if_free_reports_exact_invocation_without_claiming_an_externally_started_unit(
    tmp_path, monkeypatch, backends, already_started
):
    backend, _, adapters = backends
    invocation = "b" * 32
    backend.managed_service_state.return_value = service_state(
        "active" if already_started else "inactive", invocation
    )
    start = Mock(return_value=invocation)
    monkeypatch.setattr(adapters["qwen4"], "start", start)

    result = handoff.handoff(backend, tmp_path, adapters, "qwen4", True, if_free=True)

    assert result == {"target": "qwen4", "state": "starting", "stopped": False,
                      "invocation_id": None if already_started else invocation, "active_invocation_id": invocation}
    assert start.call_count == int(not already_started)
    assert backend.resource_number.call_count == int(not already_started)


def test_qwen4_explicit_attach_reports_the_existing_invocation(tmp_path, monkeypatch, backends):
    backend, _, adapters = backends
    invocation = "b" * 32
    backend.managed_service_state.return_value = service_state("active", invocation)
    wait_ready = Mock()
    monkeypatch.setattr(adapters["qwen4"], "wait_ready", wait_ready)

    result = handoff.handoff(backend, tmp_path, adapters, "qwen4", True)

    wait_ready.assert_called_once_with(tmp_path, invocation)
    assert result == {"target": "qwen4", "stopped": False, "invocation_id": None,
                      "active_invocation_id": invocation}


def test_if_free_reports_remote_gpu_lock_contention(capsys, monkeypatch):
    class Locked(RuntimeError):
        pass

    def locked():
        raise Locked("a model start is running")

    monkeypatch.setattr(handoff.os, "umask", Mock())
    monkeypatch.setattr(handoff.signal, "signal", Mock())
    backend = SimpleNamespace(gpu_model_lock=locked, GpuModelLockBusy=Locked)
    assert handoff.on_host(backend, {}, PROFILES, "qwen4", True, if_free=True) == 75
    assert json.loads(capsys.readouterr().out) == {"target": "qwen4", "state": "busy", "reason": "operation-in-progress"}


@pytest.fixture
def current_probe(backends, monkeypatch):
    backend, controller, adapters = backends
    fleet = Mock(return_value={"state": "resident", "in_flight": 0, "waiting": 0})
    monkeypatch.setattr(handoff.FleetBackend, "fleet", fleet)
    for name in ("handoff", "signal_once", "wait_for_gpu"):
        monkeypatch.setattr(handoff, name, Mock(side_effect=AssertionError(f"unexpected {name}")))
    return backend, controller, adapters["qwen4"].identity, fleet


@pytest.mark.parametrize(("legacy", "native_state", "expected"), [
    (False, None, (None, None)),
    (True, None, ("qwen38", "qwen38")),
    (False, "resident", ("qwen4", "qwen4")),
    (False, "cold", (None, "qwen4")),
    (False, "parked", (None, "qwen4")),
])
def test_current_reports_r9700_residency(current_probe, capsys, legacy, native_state, expected):
    backend, controller, native_id, fleet = current_probe
    report = dict(zip(("backend", "configured_backend"), expected))
    if legacy:
        controller.inspect.return_value = {"Id": "a" * 64, "State": {"Running": True}}
    if native_state:
        backend.managed_service_state.return_value = service_state("active")
        native_id.return_value = "c" * 64
        fleet.return_value["state"] = native_state
        report["model"] = {"provider": PROFILES["qwen4"]["provider"], "modelId": PROFILES["qwen4"]["model"]}

    assert handoff.current_on_host(backend, {}, PROFILES) == 0
    assert json.loads(capsys.readouterr().out) == report
    backend.Controller.assert_called_once_with({}, read_only=True)
    backend.gpu_model_lock.assert_called_once_with(read_only=True)
    assert controller.ready.call_count == int(legacy)
    assert fleet.call_count == int(native_state is not None)


@pytest.mark.parametrize(("legacy", "service_status", "container", "fleet_state", "used", "error"), [
    (True, "active", True, "resident", 0, "multiple chat backends"),
    (False, "inactive", True, None, 0, "outside its service"),
    (False, "deactivating", True, None, 0, "active Qwen4 service"),
    (False, "active", False, None, 0, "active Qwen4 service"),
    (False, "active", True, "loading", 0, "fleet residency"),
    (False, "active", True, "cold", 2 * 1024**3, "without a verified resident model"),
    (False, "inactive", False, None, None, "cannot verify R9700 VRAM usage"),
])
def test_current_leaves_uncertain_ownership_unknown(
    current_probe, capsys, legacy, service_status, container, fleet_state, used, error
):
    backend, controller, native_id, fleet = current_probe
    if legacy:
        controller.inspect.return_value = {"Id": "a" * 64, "State": {"Running": True}}
    backend.managed_service_state.return_value = service_state(service_status)
    backend.resource_number.return_value = used
    native_id.return_value = "c" * 64 if container else None
    fleet.return_value["state"] = fleet_state

    assert handoff.current_on_host(backend, {}, PROFILES) == 2
    reported = capsys.readouterr()
    assert reported.out == ""
    assert error in reported.err


@pytest.mark.parametrize(("status", "model_matches", "state", "max_priority", "ready"), [
    (503, True, "cold", 1, True),
    (503, True, "parked", 1, True),
    (503, True, "parked", 2, True),
    (503, True, "failed", 1, False),
    (503, False, "cold", 1, False),
    (200, True, "cold", 1, False),
])
def test_fleet_readiness_requires_a_matching_model_scoped_lazy_load_response(
    tmp_path, monkeypatch, backends, status, model_matches, state, max_priority, ready
):
    backend, _, adapters = backends
    adapter = adapters["qwen4"]
    model = adapter.profile["model"]
    invocation = "b" * 32
    adapter.identity.return_value = "a" * 64
    backend.managed_service_state.return_value = service_state("active", invocation)
    connection = Mock()
    connection.getresponse.side_effect = [
        SimpleNamespace(status=503, read=Mock(return_value=b"")),
        SimpleNamespace(status=status, read=Mock(return_value=json.dumps({
            "model": model if model_matches else "different-model", "status": state,
        }).encode())),
        SimpleNamespace(status=200, read=Mock(return_value=json.dumps({
            "data": [{"id": model, "max_model_len": adapter.profile["contextWindow"]}],
        }).encode())),
        SimpleNamespace(status=200, read=Mock(return_value=json.dumps({
            "schema": "urn:qwen-r9700:chat-scheduling:v1", "max_priority": max_priority, "tool_grace_seconds": 2,
        }).encode())),
    ]
    monkeypatch.setattr(handoff.http.client, "HTTPConnection", Mock(return_value=connection))

    def check_once(check, deadline, message):
        if not check():
            raise TimeoutError(message)

    monkeypatch.setattr(handoff, "wait_for", check_once)
    if ready:
        adapter.wait_ready(tmp_path, invocation)
    else:
        with pytest.raises(TimeoutError, match="did not become ready"):
            adapter.wait_ready(tmp_path, invocation)

    calls = [call("GET", "/health"), call("GET", f"/health?model={model}")]
    if ready:
        calls.append(call("GET", "/v1/models"))
        calls.append(call("GET", f"/v1/chat/scheduling?model={model}"))
    assert connection.request.call_args_list == calls


def third_profile(root):
    model = {
        "adapter": "systemd-fleet",
        "label": "Fixture Model",
        "provider": "fixture-r9700",
        "model": "fixture-model",
        "modelFile": "models-fixture.json",
        "unit": "fixture-radiance.service",
        "container": "fixture-radiance",
        "image": "f" * 64,
        "port": 8090,
        "localPort": 18090,
    }
    path = root / radiance_backend.PI_BACKEND_PROFILES
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({
        "schema": radiance_backend.PI_BACKEND_SCHEMA,
        "backends": {**PROFILES, "fixture-model": model},
    }))
    return client.load_profiles(root)


@pytest.mark.parametrize("endpoint_ready", [True, False])
def test_third_profile_swaps_services_and_restores_after_failed_readiness(
    tmp_path, monkeypatch, backends, endpoint_ready
):
    backend, controller, _ = backends
    profiles = third_profile(tmp_path)
    adapters = handoff.adapters_for(backend, controller, profiles)
    original = adapters["qwen4"]
    destination = adapters["fixture-model"]
    units = {
        original.profile["unit"]: service_state("active", "a" * 32),
        destination.profile["unit"]: service_state("inactive", "b" * 32),
    }
    backend.managed_service_state.side_effect = lambda unit, label: units[unit]
    for adapter, identity in ((original, "a" * 64), (destination, "b" * 64)):
        monkeypatch.setattr(
            adapter, "identity", lambda a=adapter, i=identity: i if a.service()["ActiveState"] == "active" else None
        )

        def request(path, a=adapter, *, payload=None):
            if path == "/health":
                return b""
            if path == "/admin/fleet":
                return json.dumps({"models": [{
                    "id": a.profile["model"], "state": "resident", "in_flight": 0, "waiting": 0,
                }]})
            if path.startswith("/v1/chat/admission?"):
                return json.dumps({"model": a.profile["model"], **payload})
            if path.startswith("/v1/chat/scheduling?"):
                return json.dumps({
                    "schema": "urn:qwen-r9700:chat-scheduling:v1", "max_priority": 1, "tool_grace_seconds": 2,
                })
            assert path == "/v1/models"
            model = a.profile["model"] if a is original or endpoint_ready else "wrong-model"
            return json.dumps({"data": [{"id": model, "max_model_len": a.profile.get("contextWindow")}]})

        monkeypatch.setattr(adapter, "request", request)

    def execute(*args, timeout):
        if args[:2] == ("podman", "kill"):
            adapter = original if args[-1] == "a" * 64 else destination
            units[adapter.profile["unit"]] = service_state()
        else:
            assert args[:3] == ("systemctl", "--user", "start")
            invocation = "c" * 32 if args[-1] == original.profile["unit"] else "b" * 32
            units[args[-1]] = service_state("active", invocation)
        return SimpleNamespace(returncode=0)

    command = Mock(side_effect=execute)
    monkeypatch.setattr(handoff, "command", command)
    with pytest.raises(handoff.StartupDeferred, match="Qwen4 owns") as occupied:
        handoff.handoff(backend, tmp_path, adapters, destination.name, True, if_free=True)
    assert occupied.value.reason == "qwen4-active"
    command.assert_not_called()

    if endpoint_ready:
        assert handoff.handoff(backend, tmp_path, adapters, destination.name, True) == {
            "target": destination.name,
            "stopped": True,
            "invocation_id": "b" * 32,
            "previous_backend": original.name,
        }
        expected = destination
    else:
        with pytest.raises(RuntimeError, match=r"endpoint does not advertise fixture-model\. Restored Qwen4"):
            handoff.handoff(backend, tmp_path, adapters, destination.name, True)
        expected = original

    assert handoff.current_backend(backend, tmp_path, adapters) == {
        "backend": expected.name,
        "configured_backend": expected.name,
        "model": {"provider": expected.profile["provider"], "modelId": expected.profile["model"]},
    }
    assert command.call_args_list[:2] == [
        call("podman", "kill", "--signal", "TERM", "a" * 64, timeout=10),
        call("systemctl", "--user", "start", destination.profile["unit"], timeout=30),
    ]
    if not endpoint_ready:
        assert command.call_args_list[2:] == [
            call("podman", "kill", "--signal", "TERM", "b" * 64, timeout=10),
            call("systemctl", "--user", "start", original.profile["unit"], timeout=30),
        ]


def test_direct_legacy_start_guards_against_the_third_profile(tmp_path, monkeypatch):
    profiles = third_profile(tmp_path)
    contract = radiance_backend.legacy_contract(client.ROOT, profiles=profiles)
    active = profiles["fixture-model"]["unit"]
    monkeypatch.setattr(
        radiance_backend, "managed_service_state",
        lambda unit, label: service_state("active" if unit == active else "inactive"),
    )
    podman = Mock(return_value=SimpleNamespace(returncode=1))
    monkeypatch.setattr(radiance_backend.subprocess, "run", podman)

    with pytest.raises(RuntimeError, match="Fixture Model owns the R9700"):
        radiance_backend.require_managed_services_stopped(contract["managed_services"], contract["legacy_label"])

    assert podman.call_args.args[0] == ["podman", "container", "exists", profiles["qwen4"]["container"]]


def test_current_does_not_create_remote_control_state(tmp_path, monkeypatch):
    runtime = tmp_path / "runtime"
    runtime.mkdir(mode=0o700)
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(runtime))
    contract = radiance_backend.legacy_contract(client.ROOT, cache_root=str(tmp_path / "cache"))
    with radiance_backend.gpu_model_lock(read_only=True):
        radiance_backend.Controller(contract, read_only=True)
    assert list(runtime.iterdir()) == []
    assert not Path(contract["cache_root"]).exists()
    with (
        radiance_backend.gpu_model_lock(),
        pytest.raises(radiance_backend.GpuModelLockBusy),
        radiance_backend.gpu_model_lock(read_only=True),
    ):
        pytest.fail("observed a GPU transition as stable")


@pytest.mark.parametrize(("flags", "deadline"), [([], client.CURRENT_SSH_SECONDS), (["--timeout", "1.2"], 1.2)])
def test_current_ssh_authenticates_and_times_out_once(monkeypatch, capsys, flags, deadline, tmp_path):
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["pi_model_backend.py", "current", "--host", "lewis@ai", *flags])
    remote = Mock(side_effect=subprocess.TimeoutExpired("ssh", deadline))
    monkeypatch.setattr(client.subprocess, "run", remote)

    assert client.main() == 2
    remote.assert_called_once()
    [argv], options = remote.call_args
    assert "BatchMode=yes" in argv
    assert "StrictHostKeyChecking=yes" in argv
    assert "ConnectionAttempts=1" in argv
    assert argv[-3:] == ["lewis@ai", "~/.local/bin/aimgr", "request"]
    assert json.loads(options["input"])["action"] == "current"
    assert options["timeout"] == deadline
    assert capsys.readouterr().out == ""


def test_service_handoff_can_require_the_existing_control_socket(tmp_path, monkeypatch):
    profile = third_profile(tmp_path)
    socket = tmp_path / "verified-socket"
    monkeypatch.setattr(client, "load_profiles", lambda _: profile)
    monkeypatch.setattr(sys, "argv", [
        "pi_model_backend.py", "fixture-model", "--start-service", "--control-socket", str(socket),
    ])
    remote = Mock(return_value=SimpleNamespace(returncode=0))
    monkeypatch.setattr(client.subprocess, "run", remote)

    assert client.main() == 0
    [argv], options = remote.call_args
    assert argv[argv.index("-S") + 1] == str(socket)
    assert "ProxyCommand=false" in argv
    assert "StrictHostKeyChecking=yes" in argv
    request = json.loads(options["input"])
    assert request["target"] == "fixture-model" and request["start_service"] and not request["if_free"]


def test_managed_client_matches_manager_release(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(tmp_path))
    from aimgr_client import digest

    argv, payload, _ = client.remote_command("qwen4", host="ai", start_service=True)
    req = json.loads(payload)
    assert argv[-2:] == ["~/.local/bin/aimgr", "request"]
    assert req["schema"] == "urn:aimgr:control:v1"
    assert req["contract"] == digest(radiance_backend.legacy_contract(client.ROOT, profiles=PROFILES))
    assert req["profiles"] == digest(PROFILES)


def test_shared_tunnel_worker_transport(monkeypatch):
    http = client.worker_http
    monkeypatch.setattr(http, "available", lambda *args: True)
    for target in ("qwen4", "qwen38", "current"):
        argv, payload, _ = client.remote_command(target, host="ai", start_service=target == "qwen4")
        assert argv == [sys.executable, http.__file__]
        req = json.loads(payload)
        path, body = http.route(req)
        if target == "current":
            assert path == "/v1/manager/workers?view=current" and body is None
        else:
            assert path == f"/v1/manager/workers/{target}/load"
            assert body["mode"] == "pinned"
            assert body["profiles"] == req["profiles"] and body["contract"] == req["contract"]
            assert body["start_service"] == (target == "qwen4")
    run = Mock(return_value=75)
    monkeypatch.setattr(http, "run", run)
    monkeypatch.setattr(sys, "argv", ["pi_model_backend.py", "qwen4", "--unload"])
    assert client.main() == 75
    path, body = http.route(run.call_args.args[0])
    assert path == "/v1/manager/workers/qwen4/unload"
    assert body["mode"] == "pinned" and len(body["contract"]) == len(body["profiles"]) == 64


def test_native_unload_requires_shared_tunnel(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["pi_model_backend.py", "qwen4", "--unload"])
    monkeypatch.setattr(client.subprocess, "run", Mock(side_effect=AssertionError("unexpected SSH")))
    assert client.main() == 2
    assert "shared tunnel" in capsys.readouterr().err
