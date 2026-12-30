from __future__ import annotations

import errno
import hashlib
import json
import os
import pty
import select
import shutil
import signal
import subprocess
import time
from itertools import pairwise
from pathlib import Path

import pytest
from pi_client_paths import pi_client_root
from test_radiance_port_allocation import (
    RADIANCE_LAUNCHER,
    _fake_environment,
    _write_executable,
)

SDK = json.loads((pi_client_root() / "integrations/pi/client-manifest.json").read_text())["sdk"]
SDK_VERSION = SDK["version"]

QWEN38_MODEL = "qwen-r9700/qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate"
QWEN4_MODEL = "qwen4-r9700/qwen4-35b-a3b-uncensored"


def _offline_environment(tmp_path: Path, mode: str) -> tuple[dict[str, str], Path, Path]:
    environment, home, project = _fake_environment(tmp_path)
    environment.update(
        {
            "FAKE_BACKEND_MODE": mode,
            "FAKE_PI_VERSION": SDK_VERSION,
            "FAKE_SSH_CALLS": str(tmp_path / "ssh-calls.jsonl"),
            "FAKE_PI_INVOCATION": str(tmp_path / "pi-invocation.json"),
        }
    )
    fake_bin = tmp_path / "bin"
    sdk = home / f".local/share/qwen-r9700/pi/{SDK_VERSION}/node_modules/@earendil-works"
    (fake_bin / "core").symlink_to(sdk / "pi-coding-agent/dist/core", target_is_directory=True)
    _write_executable(
        fake_bin / "ssh",
        """\
#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys
import time

arguments = sys.argv[1:]
source = "" if "-N" in arguments else sys.stdin.read()
if "-L" in arguments:
    kind = "tunnel"
elif "--startup-warmup" in arguments:
    kind = "warmup"
elif arguments[-1] == "request" and json.loads(source)["action"] == "current":
    kind = "current-backend"
elif "validate_container()" in source:
    kind = "authenticate-backend"
elif arguments[-1] == "request" and json.loads(source)["action"] == "handoff":
    kind = "guarded-start"
else:
    kind = "preflight"
with Path(os.environ["FAKE_SSH_CALLS"]).open("a") as output:
    output.write(json.dumps({
        "kind": kind, "arguments": arguments, "pid": os.getpid(),
        "parent_pid": os.getppid(),
        "start_ticks": Path("/proc/self/stat").read_text().rpartition(")")[2].split()[19],
    }) + "\\n")
mode = os.environ["FAKE_BACKEND_MODE"]
if mode == "transport-stalled":
    time.sleep(60)
    sys.exit(255)
if mode == "transport-offline":
    print("ssh: connect to host synthetic.invalid port 22: Connection refused", file=sys.stderr)
    sys.exit(255)
if kind == "current-backend":
    current = os.environ.get("FAKE_CURRENT_BACKEND")
    configured = os.environ.get("FAKE_CONFIGURED_BACKEND", current)
    assert current in (None, "qwen38", "qwen4")
    assert configured in (None, "qwen38", "qwen4")
    print(json.dumps({"backend": current, "configured_backend": configured}))
    sys.exit(0)
if mode == "preflight-mismatch" and kind == "preflight":
    print("Radiance preflight file hash mismatch: synthetic-runtime", file=sys.stderr)
    sys.exit(2)
if kind == "tunnel":
    forward = arguments[arguments.index("-L") + 1]
    port = forward.split(":")[1]
    os.execvp("python3", ["python3", os.environ["FAKE_RADIANCE_SERVER"], port, forward.split(":")[-1]])
if kind == "warmup":
    sys.exit(0)
if kind == "guarded-start":
    assert mode in ("other-model-active", "gpu-busy", "backend-free")
    request = json.loads(source)
    assert request["target"] == "qwen38" and not request["start_service"] and request["if_free"]
    if mode == "backend-free":
        print(json.dumps({"target": "qwen38", "stopped": False, "invocation_id": None}))
        sys.exit(0)
    reason = "qwen4-active" if mode == "other-model-active" else "gpu-busy"
    print(json.dumps({"target": "qwen38", "state": "busy", "reason": reason}))
    sys.exit(75 if mode == "other-model-active" else 76)
if kind == "authenticate-backend":
    remote = arguments.index("--")
    if (mode in ("other-model-active", "gpu-busy") and arguments[remote + 6] == "0"
        or mode == "backend-free" and arguments[remote + 9] == "0"):
        sys.exit(3)
    if mode in ("other-model-active", "gpu-busy", "backend-offline"):
        print("the authenticated Radiance backend is not running", file=sys.stderr)
        sys.exit(2)
    print("existing")
""",
    )
    _write_executable(
        fake_bin / "pi",
        """\
#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys
import time

if sys.argv[1:] == ["--version"]:
    print(os.environ["FAKE_PI_VERSION"])
    sys.exit(0)
connection_path = Path(os.environ["QWEN_RADIANCE_CONNECTION_STATE"])
invocation = {
    "parent_pid": os.getppid(),
    "entry": __file__,
    "arguments": sys.argv[1:],
    "environment": {
        key: value for key, value in os.environ.items()
        if key.startswith("QWEN_RADIANCE_") or key in (
            "PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_QWEN_RECOVERY_CONFIG", "QWEN_PI_STARTUP_BACKEND", "QWEN_PI_REUSE_EXISTING",
            "QWEN_PI_STARTUP_FROM_RESIDENT", "QWEN_PI_STARTUP_IF_IDLE", "QWEN_PI_NEW_SESSION_AUTO", "QWEN_PI_RESTORE_SESSION",
            "QWEN_PI_LEGACY_MODEL", "QWEN_PI_LOCAL_REPORT_ONLY", "QWEN_PI_BUILD_PROFILE_FILES", "QWEN_PI_STAGED_ROOT",
        )
    },
    "connection": json.loads(connection_path.read_text()),
    "connection_mode": connection_path.stat().st_mode & 0o777,
}
invocation_path = Path(os.environ["FAKE_PI_INVOCATION"])
invocation_path.write_text(json.dumps(invocation))
if os.environ.get("FAKE_PI_WAIT_FOR_SSH") == "1":
    deadline = time.monotonic() + 5
    calls = Path(os.environ["FAKE_SSH_CALLS"])
    while not (calls.exists() and calls.read_text().endswith("\\n")):
        if time.monotonic() >= deadline:
            sys.exit(97)
        time.sleep(0.02)
if os.environ.get("FAKE_PI_WAIT_FOR_READY") == "1":
    if os.environ.get("FAKE_PI_REQUEST_QWEN38") == "1":
        Path(os.environ["QWEN_PI_QWEN38_REQUEST"]).touch()
    deadline = time.monotonic() + 10
    while True:
        state = json.loads(connection_path.read_text())
        if state["state"] == "ready":
            invocation["connection_after_wait"] = state
            invocation_path.write_text(json.dumps(invocation))
            break
        if time.monotonic() >= deadline:
            sys.exit(98)
        time.sleep(0.02)
""",
    )
    return environment, home, project


def _run_launcher(environment: dict[str, str], project: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [str(RADIANCE_LAUNCHER), "--no-backend-start", "--no-install", *arguments],
        cwd=project,
        env=environment,
        check=False,
        capture_output=True,
        text=True,
        timeout=15,
    )


def _same_process_alive(pid: int, start_ticks: str) -> bool:
    try:
        fields = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8").rpartition(")")[2].split()
    except FileNotFoundError:
        return False
    return fields[0] not in {"Z", "X"} and fields[19] == start_ticks


def _ssh_calls(environment: dict[str, str]) -> list[dict]:
    path = Path(environment["FAKE_SSH_CALLS"])
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


def _revise_profile(staging: Path, releases: Path, files: dict[Path, bytes]) -> Path:
    receipt = json.loads((staging / "profile.json").read_bytes())
    for relative, data in files.items():
        (staging / relative).write_bytes(data)
        receipt["files"][relative.as_posix()][0] = hashlib.sha256(data).hexdigest()
    receipt_bytes = (json.dumps(receipt, sort_keys=True, indent=2) + "\n").encode()
    (staging / "profile.json").write_bytes(receipt_bytes)
    return staging.rename(releases / hashlib.sha256(receipt_bytes).hexdigest())


def test_desktop_profile_install_and_launcher_use_the_same_release(tmp_path: Path) -> None:
    environment, home, project = _offline_environment(tmp_path, "transport-offline")
    root = RADIANCE_LAUNCHER.parents[1]
    client_root = pi_client_root()
    external = tmp_path / "separate Pi client"
    files = json.loads(subprocess.check_output(
        [str(client_root / "scripts/pi-client-inventory"), "--profile", "desktop"], env=environment,
    ))
    for relative in [*files, "scripts/pi-client-inventory", "scripts/pi-session-history"]:
        destination = external / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(client_root / relative, destination)
    # The standalone installer runs chat qualification against the staged profile.
    verifier = Path("scripts/verify-chat-compatibility.mjs")
    shutil.copy2(client_root / verifier, external / verifier)
    for directory in ("tests", "launchers"):
        (external / directory).symlink_to(client_root / directory, target_is_directory=True)
    environment["COHERENCE_PI_CLIENT_ROOT"] = str(external)
    environment.pop("PI_WINDOWS_SSH_TOOLS_ROOT", None)
    environment.pop("PI_TOOLS_ROOT", None)
    lifecycle = Path("integrations/pi/backend-lifecycle.json")
    (external / lifecycle).write_text('{"fixture":"Client reference data belongs to the standalone checkout"}\n')
    prompt_name = json.loads((client_root / "integrations/pi/client-manifest.json").read_text())["operatingPrompts"]["desktop"]
    external_prompt = external / "integrations/pi" / prompt_name
    external_prompt.write_bytes(external_prompt.read_bytes() + b"\nStandalone client prompt fixture.\n")
    install_root = home / ".local/share/qwen-r9700/pi"
    profile_root = install_root / "desktop"
    sibling = profile_root.rename(install_root.parent / "desktop")
    sibling_current = sibling / "current"
    old_release = sibling_current.resolve(strict=True)
    extension = Path("integrations/pi/qwen-response-metrics.mjs")
    shared_bytes = (external / extension).read_bytes() + b"\n// Standalone client extension fixture.\n"
    (external / extension).write_bytes(shared_bytes)
    stale_bytes = (old_release / extension).read_bytes() + b"\n// Older desktop extension.\n"
    stale = _revise_profile(old_release, sibling / "releases", {extension: stale_bytes})
    sibling_current.unlink()
    sibling_current.symlink_to(stale.relative_to(sibling))

    installed = subprocess.check_output(
        [str(root / "scripts/install-pi-client-profile")],
        cwd=project, env=environment, text=True, timeout=15,
    )
    release = Path(installed.strip())
    current = profile_root / "current"
    assert current.resolve(strict=True) == release
    assert release.parent == profile_root / "releases"
    assert release.name == hashlib.sha256((release / "profile.json").read_bytes()).hexdigest()
    assert release.name != stale.name

    external_manifest = external / "integrations/pi/client-manifest.json"
    changed_manifest = json.loads(external_manifest.read_bytes())
    changed_manifest["patchHelpers"].append("fixture-build-helper.py")
    external_manifest.write_text(json.dumps(changed_manifest))
    (external / "scripts/fixture-build-helper.py").write_text("# Used by a future SDK build.\n")

    prepared = subprocess.check_output(
        [str(root / "scripts/pi-radiance-launch-helper"), "--prepare-local", "--no-backend-start",
         "--no-install", "--remote", "lewis@ai", "--local-port", "8012", "--connection-state",
         str(tmp_path / "connection.json")],
        cwd=project, env=environment, timeout=15,
    )
    launch = json.loads(prepared)
    arguments = launch["argv"]
    extensions = [Path(value) for flag, value in zip(arguments, arguments[1:]) if flag == "--extension"]
    assert release / extension in extensions
    assert not (release / "integrations/pi/windows-ssh-transport.mjs").exists()
    settings = Path(launch["environment"]["PI_CODING_AGENT_DIR"]) / "settings.json"
    assert not {"run_remote_windows_command", "copy_windows_file"}.intersection(json.loads(settings.read_bytes())["defaultTools"])
    assert (release / extension).read_bytes() == shared_bytes
    assert (release / lifecycle).read_bytes() == (root / lifecycle).read_bytes()
    client = release / "integrations/pi"
    manifest = json.loads((client / "client-manifest.json").read_bytes())
    assert "fixture-build-helper.py" not in manifest["patchHelpers"]
    prompt = Path(arguments[arguments.index("--append-system-prompt") + 1])
    assert prompt == client / manifest["operatingPrompts"]["desktop"]
    assert prompt.read_bytes() == external_prompt.read_bytes()
    assert launch["client_profile"] == str(current.resolve())
    assert str(current / "profile.json") in json.loads(launch["environment"]["QWEN_PI_BUILD_PROFILE_FILES"])
    assert sibling_current.resolve(strict=True) == stale
    assert (sibling_current / extension).read_bytes() == stale_bytes


def test_refresh_client_updates_a_stale_release_without_rewriting_old_profile(tmp_path):
    env, home, project = _offline_environment(tmp_path, "transport-offline")
    root = RADIANCE_LAUNCHER.parents[1]
    current = home / ".local/share/qwen-r9700/pi/desktop/current"
    lifecycle = Path("integrations/pi/backend-lifecycle.json")
    original = current.resolve(strict=True)
    staging = tmp_path / "staging"
    shutil.copytree(original, staging, symlinks=True)
    old = json.loads((original / lifecycle).read_bytes())
    old["backends"]["qwen4"]["release"] = "older-0123456789abcdef"
    stale = _revise_profile(staging, original.parent, {lifecycle: json.dumps(old).encode()})
    current.unlink()
    current.symlink_to(stale.relative_to(current.parent))
    subprocess.run([str(root / "scripts/install-pi-client-profile"), "--refresh-client"],
                   cwd=project, env=env, check=True, timeout=15)
    assert (current / lifecycle).read_bytes() == (root / lifecycle).read_bytes()
    assert json.loads((stale / lifecycle).read_bytes()) == old


def test_regular_desktop_registry_matches_the_host_and_preserves_unrelated_entries(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-offline")
    environment.pop("NODE_COMPILE_CACHE", None)
    environment.pop("NODE_DISABLE_COMPILE_CACHE", None)
    helper = RADIANCE_LAUNCHER.with_name("pi-radiance-launch-helper")

    def prepare(host: str, port: int = 8012) -> dict:
        output = subprocess.check_output(
            [str(helper), "--prepare-local", "--no-backend-start", "--no-install",
             "--remote", host, "--local-port", str(port), "--connection-state",
             str(tmp_path / "connection.json")],
            cwd=project, env=environment, timeout=15,
        )
        return json.loads(output)

    launch = prepare("lewis@ai")
    path = Path(launch["environment"]["PI_CODING_AGENT_DIR"]) / "models.json"
    compile_cache = Path(launch["environment"]["NODE_COMPILE_CACHE"])
    assert compile_cache.parent == path.parent.parent
    assert compile_cache.is_dir() and not compile_cache.is_symlink()
    assert compile_cache.stat().st_mode & 0o777 == 0o700
    registry = json.loads(path.read_bytes())
    qwen4 = registry["providers"]["qwen4-r9700"]
    assert qwen4["baseUrl"] == "http://127.0.0.1:18084/v1"
    assert qwen4["models"][0]["id"] == "qwen4-35b-a3b-uncensored"
    assert registry["providers"]["qwen-r9700"]["baseUrl"] == "http://127.0.0.1:8012/v1"
    assert set(launch["backend_providers"]) == {"qwen-r9700", "qwen4-r9700"}
    assert set(launch["environment"]["QWEN_AIMGR_PORTS"].split(",")) == {"8012", "18084"}
    assert Path(launch["environment"]["QWEN_PI_QWEN4_LAUNCHER"]).name == "pi-qwen4-radiance"
    assert Path(launch["environment"]["QWEN_PI_MODEL_BACKEND"]).name == "pi_model_backend.py"
    assert launch["argv"][launch["argv"].index("--model") + 1].startswith("qwen-r9700/")
    assert any(Path(argument).name == "qwen4-telemetry.ts" for argument in launch["argv"])
    assert any(Path(argument).name == "qwen-model-switch.mjs" for argument in launch["argv"])

    registry["extra"] = {"desktop": True}
    registry["providers"]["other"] = {"name": "Preserve this provider"}
    path.write_text(json.dumps(registry))
    environment["NODE_DISABLE_COMPILE_CACHE"] = "1"
    alternate = prepare("other-host")
    assert "NODE_COMPILE_CACHE" not in alternate["environment"]
    del registry["providers"]["qwen4-r9700"]
    assert json.loads(path.read_bytes()) == registry
    assert alternate["backend_providers"] == launch["backend_providers"]
    assert "QWEN_PI_QWEN4_LAUNCHER" not in alternate["environment"]
    # The common extension also serves chat-only clients. Alternate hosts must
    # never inherit the desktop's privileged model control helpers.
    assert sum(Path(argument).name == "qwen-model-switch.mjs" for argument in alternate["argv"]) == 1
    assert "QWEN_PI_SERVICE_LAUNCHER" not in alternate["environment"]
    assert "QWEN_PI_MODEL_BACKEND" not in alternate["environment"]

    environment.pop("NODE_DISABLE_COMPILE_CACHE")
    environment["NODE_COMPILE_CACHE"] = str(tmp_path / "custom-cache")
    assert "NODE_COMPILE_CACHE" not in prepare("ai")["environment"]
    registry["providers"]["qwen4-r9700"] = qwen4
    assert json.loads(path.read_bytes()) == registry

    same_port = prepare("ai", 18084)
    same_port_models = Path(same_port["environment"]["PI_CODING_AGENT_DIR"]) / "models.json"
    conflicting_registry = json.loads(same_port_models.read_bytes())
    assert "qwen4-r9700" not in conflicting_registry["providers"]
    conflicting_registry["providers"]["qwen4-r9700"] = qwen4
    same_port_models.write_text(json.dumps(conflicting_registry))
    same_port = prepare("ai", 18084)
    assert "qwen4-r9700" not in json.loads(same_port_models.read_bytes())["providers"]
    assert "QWEN_PI_SERVICE_PROFILES" not in same_port["environment"]


def test_reopening_with_no_install_refreshes_desktop_client_files(tmp_path: Path) -> None:
    environment, home, project = _offline_environment(tmp_path, "transport-offline")
    install_root = home / ".local/share/qwen-r9700/pi"
    current = install_root / "desktop/current"
    installed = current.resolve(strict=True)
    client_dir = Path("integrations/pi")
    manifest = json.loads((installed / client_dir / "client-manifest.json").read_bytes())
    prompt = client_dir / manifest["operatingPrompts"]["desktop"]
    extension = client_dir / "qwen-progress.mjs"
    staging = tmp_path / "old-profile"
    shutil.copytree(installed, staging, symlinks=True)
    old_prompt = b"Synthetic prompt before the user's edit.\n"
    installed_extension = (staging / extension).read_bytes() + b"\n// Pinned extension fixture.\n"
    previous = _revise_profile(staging, installed.parent, {prompt: old_prompt, extension: installed_extension})
    current.unlink()
    current.symlink_to(previous.relative_to(current.parent))

    result = _run_launcher(environment, project)
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    arguments = invocation["arguments"]
    selected = Path(arguments[arguments.index("--append-system-prompt") + 1])
    assert current.resolve() != previous
    assert selected == current.resolve() / prompt
    assert selected.read_bytes() == (pi_client_root() / prompt).read_bytes()
    assert (previous / prompt).read_bytes() == old_prompt
    assert (previous / extension).read_bytes() == installed_extension
    assert (current / extension).read_bytes() == (pi_client_root() / extension).read_bytes()


@pytest.mark.parametrize("mode", ["transport-offline", "backend-offline", "preflight-mismatch"])
@pytest.mark.parametrize("selector", ["absolute", "last", "last-equals"])
def test_reuse_opens_exact_saved_session_when_backend_is_offline(
    tmp_path: Path, mode: str, selector: str
) -> None:
    environment, _, project = _offline_environment(tmp_path, mode)
    sessions = project / ".pi" / "sessions"
    sessions.mkdir(parents=True)
    session = sessions / "2026-11-14T00-00-00-000Z_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl"
    original = b'{"type":"session","id":"synthetic-offline-session"}\n'
    session.write_bytes(original)
    before = session.stat()

    resume_args = ("--session=last",) if selector == "last-equals" else (
        "--session", str(session) if selector == "absolute" else "last"
    )
    result = _run_launcher(environment, project, *resume_args)

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_text(encoding="utf-8"))
    arguments = invocation["arguments"]
    assert arguments[arguments.index("--session") + 1] == str(session)
    assert arguments[arguments.index("--session-dir") + 1] == str(sessions)
    assert "--no-context-files" in arguments
    assert invocation["environment"]["PI_OFFLINE"] == "1"
    assert invocation["connection"]["schema"] == "coherence.pi.backend-connection.v1"
    assert invocation["connection"]["state"] in {"offline", "checking"}
    assert invocation["connection"]["local_port"] == int(
        invocation["environment"]["QWEN_RADIANCE_LOCAL_PORT"]
    )
    assert invocation["connection_mode"] == 0o600
    supervisor_pid = invocation["connection"]["supervisor_pid"]
    supervisor_start = invocation["connection"]["supervisor_start_ticks"]
    assert supervisor_pid >= 2
    assert isinstance(supervisor_start, str) and supervisor_start.isdecimal()
    assert not _same_process_alive(supervisor_pid, supervisor_start)
    assert session.read_bytes() == original
    assert (session.stat().st_dev, session.stat().st_ino) == (before.st_dev, before.st_ino)
    assert not any(call["kind"] in {"guarded-start", "warmup"} for call in _ssh_calls(environment))


@pytest.mark.parametrize(
    "resume_args, forwarded",
    [
        (("--session", "last"), []),
        (("--session=last",), []),
        (("--continue",), ["--continue"]),
        (("-c",), ["-c"]),
    ],
)
def test_resume_flags_open_an_empty_workspace(tmp_path: Path, resume_args, forwarded) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-offline")
    result = _run_launcher(environment, project, *resume_args, "--name", "Fresh chat")

    assert result.returncode == 0, result.stderr
    assert "no project session exists" not in result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    assert not any(arg == "--session" or arg.startswith("--session=") for arg in args)
    assert args[-(len(forwarded) + 2):] == [*forwarded, "--name", "Fresh chat"]
    assert args[args.index("--session-dir") + 1] == str(project / ".pi" / "sessions")
    assert args[args.index("--model") + 1] == QWEN4_MODEL
    assert invocation["environment"]["QWEN_PI_STARTUP_IF_IDLE"] == "0"
    assert [call["kind"] for call in _ssh_calls(environment)] == ["current-backend"]


def test_an_unknown_session_id_still_fails(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-offline")
    result = _run_launcher(environment, project, "--session", "missing-id")

    assert result.returncode != 0
    assert "cannot resolve project session: missing-id" in result.stderr
    assert not Path(environment["FAKE_PI_INVOCATION"]).exists()


@pytest.mark.parametrize("selector,resident,expected", [
    ("plain", "qwen38", QWEN38_MODEL),
    ("plain", "qwen4", QWEN4_MODEL),
    ("plain", None, QWEN4_MODEL),
    ("no-session", "qwen38", QWEN38_MODEL),
    ("new-path", "qwen4", QWEN4_MODEL),
    ("empty-path", None, QWEN4_MODEL),
    ("session-id", "qwen38", QWEN38_MODEL),
])
def test_new_chat_uses_resident_model_or_qwen4(tmp_path: Path, selector, resident, expected) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    if resident:
        environment["FAKE_CURRENT_BACKEND"] = resident
    else:
        environment["FAKE_CONFIGURED_BACKEND"] = "qwen4"  # Parked, with no resident model.
    _write_saved_chat(project)  # A new chat ignores other chats in the workspace.
    session = project / "new chat.jsonl"
    if selector == "empty-path":
        session.touch()
    selectors = {"plain": [], "no-session": ["--", "--no-session"], "new-path": ["--session", str(session)],
                 "empty-path": ["--session", str(session)], "session-id": ["--", "--session-id", "new-id"]}
    result = _run_launcher(environment, project, *selectors[selector])

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    if selector in ("new-path", "empty-path"):
        assert args[args.index("--session") + 1] == str(session)
    assert args[args.index("--model") + 1] == expected
    env = invocation["environment"]
    assert env["QWEN_PI_STARTUP_BACKEND"] == (resident or "qwen4")
    assert env["QWEN_PI_LEGACY_MODEL"] == QWEN38_MODEL
    assert env["QWEN_PI_STARTUP_FROM_RESIDENT"] == ("1" if resident else "0")
    assert env["QWEN_PI_STARTUP_IF_IDLE"] == "0"
    assert env["QWEN_PI_NEW_SESSION_AUTO"] == "1"
    kinds = [call["kind"] for call in _ssh_calls(environment)]
    assert kinds.count("current-backend") == 1
    assert "guarded-start" not in kinds
    if expected == QWEN4_MODEL:
        assert kinds == ["current-backend"]


def test_fresh_qwen4_fallback_requires_its_configured_port(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    _write_executable(tmp_path / "bin/ss", "#!/bin/sh\nexit 0\n")
    result = _run_launcher(environment, project, "--local-port", "18084")
    assert result.returncode == 2
    assert "Qwen4 is unavailable" in result.stderr
    assert not Path(environment["FAKE_PI_INVOCATION"]).exists()


def test_new_chat_never_starts_qwen38_if_residency_changes(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "other-model-active")
    environment["FAKE_CURRENT_BACKEND"] = "qwen38"  # Ownership changes after this sample.
    result = subprocess.run([str(RADIANCE_LAUNCHER), "--no-install"], cwd=project, env=environment,
                            capture_output=True, text=True, timeout=15, check=False)
    assert result.returncode == 2
    assert [call["kind"] for call in _ssh_calls(environment)] == [
        "current-backend", "preflight", "authenticate-backend",
    ]
    assert not Path(environment["FAKE_PI_INVOCATION"]).exists()


def _write_saved_chat(project: Path, provider="qwen4-r9700", model="qwen4-35b-a3b-uncensored") -> Path:
    directory = project / ".pi/sessions"
    directory.mkdir(parents=True, exist_ok=True)
    session_id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    session = directory / f"2026-11-14T00-00-00-000Z_{session_id}.jsonl"
    timestamp = "2026-11-14T00:00:00Z"
    entries = [
        {"type": "session", "version": 3, "id": session_id, "cwd": str(project), "timestamp": timestamp},
        {"type": "model_change", "id": "native", "parentId": None, "timestamp": timestamp,
         "provider": provider, "modelId": model},
        {"type": "model_change", "id": "other", "parentId": None, "timestamp": timestamp,
         "provider": "qwen-r9700", "modelId": "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate"},
        {"type": "custom", "id": "advanced", "parentId": "native", "timestamp": timestamp,
         "customType": "pi-session-leaf-v1"},
    ]
    session.write_text("".join(json.dumps(entry) + "\n" for entry in entries), encoding="utf-8")
    return session


@pytest.mark.parametrize("selector", ["path", "id", "session-id", "last", "continue", "-c"])
@pytest.mark.parametrize("bundled", [False, True], ids=["unbundled", "bundled"])
def test_reuse_carries_the_saved_branch_model_offline(tmp_path: Path, selector: str, bundled: bool) -> None:
    environment, home, project = _offline_environment(tmp_path, "transport-offline")
    if bundled:
        link = home / ".local/bin/pi"
        original = link.resolve(strict=True)
        dist = tmp_path / "sdk/dist"
        bundle = dist / "bundle"
        bundle.mkdir(parents=True)
        (dist / "core").symlink_to(original.parent / "core", target_is_directory=True)
        cli = bundle / "cli.js"
        shutil.copy2(original, cli)
        link.unlink()
        link.symlink_to(cli)
    session = _write_saved_chat(project)
    before = session.read_bytes()
    options = {
        "path": ["--session", str(session)], "id": ["--session", "bbbbbbbb-bbbb"],
        "session-id": ["--", "--session-id", session.stem.split("_")[-1]],
        "last": ["--session", "last"], "continue": ["--continue"], "-c": ["-c"],
    }

    result = _run_launcher(environment, project, *options[selector])

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    if selector == "session-id":
        assert args[args.index("--session-id") + 1] == session.stem.split("_")[-1]
    else:
        assert args[args.index("--session") + 1] == str(session)
    assert args[args.index("--model") + 1] == QWEN4_MODEL
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
    assert invocation["environment"]["QWEN_PI_REUSE_EXISTING"] == "1"
    assert invocation["environment"]["QWEN_PI_RESTORE_SESSION"] == "1"
    assert not _ssh_calls(environment)
    assert session.read_bytes() == before


def test_normal_resume_without_a_resident_model_restores_the_saved_qwen4(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    session = _write_saved_chat(project)
    result = subprocess.run(
        [str(RADIANCE_LAUNCHER), "--no-install", "--session", str(session)],
        cwd=project, env=environment, capture_output=True, text=True, timeout=15, check=False,
    )
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    assert args[args.index("--model") + 1] == QWEN4_MODEL
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
    assert invocation["environment"]["QWEN_PI_STARTUP_FROM_RESIDENT"] == "0"
    assert invocation["environment"]["QWEN_PI_REUSE_EXISTING"] == "1"
    assert invocation["environment"]["QWEN_PI_RESTORE_SESSION"] == "1"
    assert not _ssh_calls(environment)


@pytest.mark.parametrize(
    "startup_flags, has_saved_model",
    [pytest.param((), True, id="saved-qwen38"), pytest.param(("--reuse-existing",), False, id="header-only")],
)
def test_resume_last_prefers_saved_model_over_resident_qwen4(tmp_path: Path, startup_flags, has_saved_model: bool) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    environment["FAKE_CURRENT_BACKEND"] = "qwen4"
    session = _write_saved_chat(project, *QWEN38_MODEL.split("/", 1))
    if not has_saved_model:
        session.write_bytes(session.read_bytes().splitlines(keepends=True)[0])
    before = session.read_bytes()

    result = subprocess.run(
        [str(RADIANCE_LAUNCHER), *startup_flags, "--no-install", "--session", "last"],
        cwd=project, env=environment, capture_output=True, text=True, timeout=15, check=False,
    )

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    assert args[args.index("--session") + 1] == str(session)
    assert args[args.index("--model") + 1] == (QWEN38_MODEL if has_saved_model else QWEN4_MODEL)
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == ("qwen38" if has_saved_model else "qwen4")
    assert invocation["environment"]["QWEN_PI_STARTUP_FROM_RESIDENT"] == ("0" if has_saved_model else "1")
    assert invocation["environment"]["QWEN_PI_RESTORE_SESSION"] == "1"
    calls = [call["kind"] for call in _ssh_calls(environment)]
    if has_saved_model:
        assert "current-backend" not in calls
        assert "guarded-start" not in calls
    else:
        assert calls == ["current-backend"]
    assert session.read_bytes() == before


@pytest.mark.parametrize("selector", [["--resume"], ["-r"], ["--fork", "branch.jsonl"]])
def test_late_session_selection_leaves_the_model_to_pi(tmp_path: Path, selector) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    environment["FAKE_CURRENT_BACKEND"] = "qwen4"
    result = _run_launcher(environment, project, "--", *selector)
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    assert "--model" not in invocation["arguments"]
    assert invocation["environment"]["QWEN_PI_RESTORE_SESSION"] == "1"
    assert not _ssh_calls(environment)


@pytest.mark.parametrize("resident", ["qwen4", None])
def test_obsolete_saved_managed_model_absent_from_registry(tmp_path: Path, resident: str | None) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    if resident is not None:
        environment["FAKE_CURRENT_BACKEND"] = resident
    obsolete = "qwen-r9700/obsolete-qwen-model"
    session = _write_saved_chat(project, *obsolete.split("/", 1))
    before = session.read_bytes()

    result = _run_launcher(environment, project, "--session", str(session))

    invocation_path = Path(environment["FAKE_PI_INVOCATION"])
    assert result.returncode != 0
    assert f'Saved model "{obsolete}" is unavailable' in result.stderr
    assert not invocation_path.exists()
    assert not _ssh_calls(environment)
    assert session.read_bytes() == before


def test_continue_keeps_qwen4_when_qwen38_is_resident(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    environment["FAKE_CURRENT_BACKEND"] = "qwen38"
    session = _write_saved_chat(project)
    before = session.read_bytes()

    result = _run_launcher(environment, project, "--continue")

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    assert args[args.index("--session") + 1] == str(session)
    assert args[args.index("--model") + 1] == QWEN4_MODEL
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
    assert invocation["environment"]["QWEN_PI_STARTUP_FROM_RESIDENT"] == "0"
    assert invocation["environment"]["QWEN_PI_REUSE_EXISTING"] == "1"
    assert not _ssh_calls(environment)
    assert session.read_bytes() == before


def test_parked_qwen4_does_not_override_the_saved_qwen38(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "other-model-active")
    environment["FAKE_CONFIGURED_BACKEND"] = "qwen4"
    session = _write_saved_chat(project, *QWEN38_MODEL.split("/", 1))

    result = _run_launcher(environment, project, "--session", str(session))

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    assert args[args.index("--model") + 1] == QWEN38_MODEL
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen38"
    kinds = [call["kind"] for call in _ssh_calls(environment)]
    assert "current-backend" not in kinds
    assert "guarded-start" not in kinds


@pytest.mark.parametrize("fresh", [False, True])
def test_stalled_current_backend_probe_opens_chat_and_exits(tmp_path: Path, fresh: bool) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-stalled")
    session = _write_saved_chat(project)
    try:
        started = time.monotonic()
        result = _run_launcher(environment, project, *([] if fresh else ["--session", str(session)]))

        assert result.returncode == 0, result.stderr
        assert time.monotonic() - started < 8
        invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
        args = invocation["arguments"]
        assert args[args.index("--model") + 1] == QWEN4_MODEL
        assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
        assert invocation["environment"]["QWEN_PI_STARTUP_IF_IDLE"] == "0"
        calls = _ssh_calls(environment)
        assert [call["kind"] for call in calls] == (["current-backend"] if fresh else [])
        if fresh:
            assert not _same_process_alive(calls[0]["pid"], calls[0]["start_ticks"])
    finally:
        for call in _ssh_calls(environment):
            if _same_process_alive(call["pid"], call["start_ticks"]):
                try:
                    os.kill(call["pid"], signal.SIGKILL)
                except ProcessLookupError:
                    pass


def test_explicit_qwen4_on_new_chat_routes_startup_to_native(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-offline")
    result = subprocess.run(
        [str(RADIANCE_LAUNCHER), "--no-install", "--", "--model", "qwen4-r9700/qwen4-35b-a3b-uncensored"],
        cwd=project, env=environment, capture_output=True, text=True, timeout=15, check=False,
    )
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
    assert invocation["environment"]["QWEN_PI_NEW_SESSION_AUTO"] == "0"
    assert invocation["environment"]["QWEN_PI_STARTUP_IF_IDLE"] == "0"
    assert not Path(environment["FAKE_SSH_CALLS"]).exists()


def test_later_qwen38_selection_wakes_the_supervisor_after_native_startup(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    session = _write_saved_chat(project)
    environment.update(FAKE_PI_REQUEST_QWEN38="1", FAKE_PI_WAIT_FOR_READY="1")
    result = _run_launcher(environment, project, "--session", str(session))

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
    assert invocation["connection"]["connection_attempt"] == 0
    assert invocation["connection_after_wait"]["state"] == "ready"


def test_resume_honors_explicit_model_and_guards_an_unscoped_api_key(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    environment["FAKE_CURRENT_BACKEND"] = "qwen4"
    session = _write_saved_chat(project)
    result = _run_launcher(environment, project, "--session", str(session), "--api-key", "fixture")
    assert result.returncode != 0
    assert "Use --model explicitly with --api-key" in result.stderr
    assert not _ssh_calls(environment)
    result = _run_launcher(environment, project, "--session", str(session), "--model", QWEN38_MODEL, "--api-key", "fixture")
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen38"
    args = invocation["arguments"]
    assert args[args.index("--api-key") + 1] == "fixture"
    assert all(call["kind"] != "current-backend" for call in _ssh_calls(environment))


def test_resume_keeps_explicit_provider_selection_when_qwen38_is_resident(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    environment["FAKE_CURRENT_BACKEND"] = "qwen38"
    session = _write_saved_chat(project)

    result = _run_launcher(environment, project, "--session", str(session), "--provider", "qwen4-r9700")

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    assert args[args.index("--model") + 1] == QWEN4_MODEL
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
    assert not _ssh_calls(environment)


def test_other_saved_providers_are_independent_of_the_radiance_backend(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    environment["FAKE_CURRENT_BACKEND"] = "qwen4"
    session = _write_saved_chat(project, provider="openai", model="gpt-4.1")
    result = subprocess.run(
        [str(RADIANCE_LAUNCHER), "--no-install", "--session", str(session)],
        cwd=project, env=environment, capture_output=True, text=True, timeout=15, check=False,
    )
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "other"
    args = invocation["arguments"]
    assert args[args.index("--model") + 1] == "openai/gpt-4.1"
    assert not Path(environment["FAKE_SSH_CALLS"]).exists()


def test_offline_preflight_still_fails_without_starting_pi(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-offline")

    result = _run_launcher(environment, project, "--preflight-only")

    assert result.returncode != 0
    assert not Path(environment["FAKE_PI_INVOCATION"]).exists()


def test_offline_reuse_does_not_bypass_the_existing_pinned_pi(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-offline")
    environment["FAKE_PI_VERSION"] = "0.84.1"

    result = _run_launcher(environment, project)

    assert result.returncode != 0
    assert not Path(environment["FAKE_PI_INVOCATION"]).exists()


@pytest.mark.parametrize("installed_version", [SDK_VERSION, "0.84.1"])
def test_managed_pi_uses_the_package_version_without_running_the_cli(tmp_path: Path, installed_version: str) -> None:
    environment, home, project = _offline_environment(tmp_path, "transport-offline")
    link = home / ".local/bin/pi"
    package = home / f".local/share/qwen-r9700/pi/{SDK_VERSION}/node_modules/@earendil-works/pi-coding-agent"
    # The installer fixture links to the verified SDK. Never write synthetic
    # package metadata or a stub CLI into that shared installation.
    if package.parent.is_symlink():
        sdk = package.parent.resolve(strict=True)
        package.parent.unlink()
        package.mkdir(parents=True)
        shutil.copy2(sdk / "pi-coding-agent/coherence-build.json", package / "coherence-build.json")
    cli = package / SDK.get("entryPoint", "dist/cli.js")
    cli.parent.mkdir(parents=True)
    source = link.read_text().replace('if sys.argv[1:] == ["--version"]:',
                                      'if sys.argv[1:] == ["--version"]:\n    sys.exit(97)', 1)
    _write_executable(cli, source)
    (package / "package.json").write_text(json.dumps({
        "name": "@earendil-works/pi-coding-agent", "version": installed_version,
    }))
    link.unlink()
    link.symlink_to(cli)

    result = _run_launcher(environment, project, "--", "-p", "/tools")

    if installed_version == SDK_VERSION:
        assert result.returncode == 0, result.stderr
        assert Path(environment["FAKE_PI_INVOCATION"]).exists()
    else:
        assert result.returncode == 2
        assert f"Pi {SDK_VERSION} is unavailable" in result.stderr
        assert not Path(environment["FAKE_PI_INVOCATION"]).exists()
    assert not _ssh_calls(environment)


def test_explicit_qwen38_launch_exits_if_host_cannot_be_reached(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-offline")
    result = subprocess.run(
        [str(RADIANCE_LAUNCHER), "--no-install", "--", "--model", QWEN38_MODEL],
        cwd=project, env=environment, capture_output=True, text=True, timeout=15, check=False,
    )
    assert result.returncode == 2
    assert "backend host could not be reached" in result.stderr
    assert not Path(environment["FAKE_PI_INVOCATION"]).exists()


@pytest.mark.parametrize("options", [["-p"], ["--mode", "json"]])
def test_local_pi_report_opens_saved_legacy_chat_without_a_backend_probe(tmp_path, options):
    environment, _, project = _offline_environment(tmp_path, "transport-offline")
    provider, model = QWEN38_MODEL.split("/", 1)
    session = _write_saved_chat(project, provider=provider, model=model)
    result = subprocess.run(
        [str(RADIANCE_LAUNCHER), "--no-install", "--session", str(session), *options, "/tools"],
        cwd=project, env=environment, capture_output=True, text=True, timeout=15, check=False,
    )
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen38"
    assert invocation["environment"]["QWEN_PI_LOCAL_REPORT_ONLY"] == "1"
    assert not _ssh_calls(environment)


@pytest.mark.parametrize("different_route", [False, True])
def test_no_install_accepts_an_older_verified_profile_with_the_same_routes(tmp_path, different_route):
    environment, home, project = _offline_environment(tmp_path, "transport-offline")
    current = home / ".local/share/qwen-r9700/pi/desktop/current"
    installed = current.resolve(strict=True)
    relative = Path("integrations/pi/backend-lifecycle.json")
    previous = json.loads((installed / relative).read_bytes())
    previous["backends"]["qwen4"].pop("release")
    previous["backends"]["qwen4"].pop("contextWindow")
    if different_route:
        previous["backends"]["qwen4"]["localPort"] += 1
    staging = tmp_path / "previous-profile"
    shutil.copytree(installed, staging, symlinks=True)
    release = _revise_profile(staging, installed.parent, {relative: json.dumps(previous).encode()})
    current.unlink()
    current.symlink_to(release.relative_to(current.parent))
    session = _write_saved_chat(project)

    result = subprocess.run(
        [str(RADIANCE_LAUNCHER), "--no-install", "--thinking", "xhigh", "--session", "last", "-p", "/tools"],
        cwd=project, env=environment, capture_output=True, text=True, timeout=15, check=False,
    )
    if different_route:
        assert result.returncode == 2
        assert "backend profiles differ" in result.stderr
        assert not Path(environment["FAKE_PI_INVOCATION"]).exists()
    else:
        assert result.returncode == 0, result.stderr
        invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
        assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
        assert invocation["arguments"][invocation["arguments"].index("--session") + 1] == str(session)
    assert not _ssh_calls(environment)
    assert current.resolve() == release


def test_radiance_local_default_resumes_with_the_selected_client(tmp_path: Path) -> None:
    environment, home, project = _offline_environment(tmp_path, "transport-offline")
    legacy_install = home / ".local/share/qwen-r9700/pi"
    legacy_link = home / ".local/bin/pi"
    legacy_target = legacy_link.readlink()
    runtime = tmp_path / "Radiance client"
    shutil.copytree(legacy_install, runtime / "install", symlinks=True)
    (runtime / "bin").mkdir()
    (runtime / "bin/pi").symlink_to(legacy_link.resolve())

    config_dir = tmp_path / "config/qwen-r9700/pi-radiance"
    config_dir.mkdir(parents=True)
    prompt = config_dir / "qwen-operating.local.md"
    prompt.write_text("Disposable desktop settings.\n")
    recovery = config_dir / "qwen-recovery.local.json"
    recovery.write_text("[]\n")
    config = config_dir / "client.json"
    config.write_text(json.dumps({"clientRoot": str(pi_client_root()), "runtimeRoot": str(runtime),
                                  "operatingPrompt": str(prompt), "recoveryConfig": str(recovery)}))
    config.chmod(0o600)
    environment["XDG_CONFIG_HOME"] = str(tmp_path / "config")
    for name in ("COHERENCE_PI_CLIENT_ROOT", "QWEN_PI_STAGED_ROOT", "PI_QWEN_RECOVERY_CONFIG"):
        environment.pop(name, None)
    session = _write_saved_chat(project)

    result = _run_launcher(environment, project, "--thinking", "xhigh", "--session", "last", "-p", "/tools")
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    args = invocation["arguments"]
    assert args[args.index("--session") + 1] == str(session)
    assert args[args.index("--thinking") + 1] == "xhigh"
    assert "powershell" in args[args.index("--exclude-tools") + 1].split(",")
    assert [args[i + 1] for i, arg in enumerate(args) if arg == "--append-system-prompt"] == [str(prompt)]
    assert invocation["environment"]["PI_QWEN_RECOVERY_CONFIG"] == str(recovery)
    assert legacy_link.readlink() == legacy_target
    assert not _ssh_calls(environment)

    preview = _run_launcher(environment, project, "--dry-run")
    assert preview.returncode == 0, preview.stderr
    assert f"preferences:  {prompt}" in preview.stdout
    prompt.unlink()
    missing = _run_launcher(environment, project, "--session", "last", "-p", "/tools")
    assert missing.returncode != 0
    assert "operating prompt" in missing.stderr


def test_pinned_restore_uses_the_verified_runtime_and_exact_extensions(tmp_path: Path) -> None:
    environment, home, project = _offline_environment(tmp_path, "online")
    environment["FAKE_CURRENT_BACKEND"] = "qwen38"
    stage = tmp_path / "original client"
    desktop = stage / "install/desktop"
    shutil.copytree(home / ".local/share/qwen-r9700/pi/desktop", desktop, symlinks=True)
    current = desktop / "current"
    profile = current.resolve(strict=True)
    current.unlink()
    current.symlink_to("releases/changed")

    package = stage / "releases/retained/install/.pi-0.91.1.source.keep/node_modules/@earendil-works/pi-coding-agent"
    cli = package / "dist/cli.js"
    cli.parent.mkdir(parents=True)
    shutil.copy2(home / ".local/bin/pi", cli)
    metadata = {"name": "@earendil-works/pi-coding-agent", "version": "0.91.1", "bin": {"pi": "dist/cli.js"}}
    (package / "package.json").write_text(json.dumps(metadata))
    sdk_name = "pi-coding-agent/dist/cli.js"
    cli_hash = hashlib.sha256(cli.read_bytes()).hexdigest()
    fingerprint = hashlib.sha256(f"{sdk_name}\0{cli_hash}\n".encode()).hexdigest()
    receipt = {
        "schema": "coherence.pi.installed-build.v1",
        "package": metadata["name"],
        "version": metadata["version"],
        "entry_point": metadata["bin"]["pi"],
        "sdk_fingerprint": fingerprint,
        "patches_verified": True,
        "sdk_files": [{"path": sdk_name, "sha256": cli_hash}],
    }
    (package / "coherence-build.json").write_text(json.dumps(receipt))
    environment["FAKE_PINNED_ENTRY"] = str(cli)
    environment["FAKE_PINNED_PROFILE"] = str(profile)
    environment["REAL_NODE"] = shutil.which("node")
    _write_executable(tmp_path / "bin/node", """\
#!/usr/bin/env python3
import json
import os
import sys

if not sys.argv[1].endswith("/pi-session-launch-model.mjs"):
    os.execv(os.environ["REAL_NODE"], ["node", *sys.argv[1:]])
request = json.load(sys.stdin)
assert "residentProviders" not in request
assert request["cli"] == os.environ["FAKE_PINNED_ENTRY"]
assert request["options"]["--session"]
assert request["clientProfile"] == os.environ["FAKE_PINNED_PROFILE"]
print(json.dumps({"backend": "qwen4", "existingSession": True,
                  "savedModel": {"provider": "qwen4-r9700", "modelId": "qwen4-35b-a3b-uncensored"}}))
""")
    external_extension = tmp_path / "captured extension.mjs"
    external_extension.write_text("export default () => {};\n")
    extension = profile / "integrations/pi/qwen-running-build-title.mjs"
    automatic_extension = home / "Dev/pi-youtube-tools/index.mjs"
    automatic_extension.parent.mkdir(parents=True)
    automatic_extension.write_text("export default () => {};\n")

    config_dir = tmp_path / "config/qwen-r9700/pi-radiance"
    config_dir.mkdir(parents=True)
    prompt = config_dir / "prompt.md"
    prompt.write_text("Disposable restore prompt.\n")
    recovery = config_dir / "recovery.json"
    recovery.write_text("[]\n")
    config = config_dir / "client.json"
    config.write_text(json.dumps({"clientRoot": str(pi_client_root()), "runtimeRoot": str(tmp_path / "current client"),
                                  "operatingPrompt": str(prompt), "recoveryConfig": str(recovery)}))
    config.chmod(0o600)
    environment["XDG_CONFIG_HOME"] = str(tmp_path / "config")
    environment["QWEN_PI_STAGED_ROOT"] = str(tmp_path / "current client")
    environment.pop("PI_QWEN_RECOVERY_CONFIG", None)

    pin = (
        "--pinned-client-profile", str(profile), "--pinned-pi-entry", str(cli),
        "--pinned-sdk-fingerprint", fingerprint, "--pinned-extension", str(external_extension),
        "--pinned-extension", str(extension),
    )
    checked = _run_launcher(environment, project, *pin, "--check-pinned-client")
    assert checked.returncode == 0, checked.stderr
    assert not (home / ".local/state").exists()
    assert not Path(environment["FAKE_PI_INVOCATION"]).exists()

    session = _write_saved_chat(project)
    result = _run_launcher(environment, project, *pin, "--session", str(session))
    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_bytes())
    assert invocation["entry"] == str(cli)
    args = invocation["arguments"]
    assert "--no-extensions" in args
    assert [value for flag, value in pairwise(args) if flag == "--extension"] == [
        str(external_extension), str(extension),
    ]
    assert args[args.index("--session") + 1] == str(session)
    assert [args[i + 1] for i, arg in enumerate(args) if arg == "--append-system-prompt"] == [str(prompt)]
    assert invocation["environment"]["QWEN_PI_STARTUP_BACKEND"] == "qwen4"
    assert invocation["environment"]["PI_QWEN_RECOVERY_CONFIG"] == str(recovery)
    assert invocation["environment"]["QWEN_PI_STAGED_ROOT"] == str(stage)
    profile_files = json.loads(invocation["environment"]["QWEN_PI_BUILD_PROFILE_FILES"])
    assert str(profile / "profile.json") in profile_files
    assert current.readlink() == Path("releases/changed")
    assert not _ssh_calls(environment)

    cli.write_bytes(cli.read_bytes() + b"\n# changed bytes\n")
    rejected = _run_launcher(environment, project, *pin, "--check-pinned-client")
    assert rejected.returncode == 2
    assert "SDK files differ from the build receipt" in rejected.stderr


def test_reuse_opens_pi_during_stalled_ssh_and_cleans_up_its_worker(tmp_path: Path) -> None:
    environment, _, project = _offline_environment(tmp_path, "transport-stalled")
    environment["FAKE_PI_WAIT_FOR_SSH"] = "1"
    calls_file = Path(environment["FAKE_SSH_CALLS"])
    try:
        started = time.monotonic()
        result = _run_launcher(environment, project, "--", "--model", QWEN38_MODEL)
        assert result.returncode == 0, result.stderr
        assert time.monotonic() - started < 10
        assert Path(environment["FAKE_PI_INVOCATION"]).exists()
        calls = [json.loads(line) for line in calls_file.read_text(encoding="utf-8").splitlines()]
        assert calls
        for call in calls:
            assert not _same_process_alive(call["pid"], call["start_ticks"])
    finally:
        if calls_file.exists():
            for line in calls_file.read_text(encoding="utf-8").splitlines():
                call = json.loads(line)
                if _same_process_alive(call["pid"], call["start_ticks"]):
                    try:
                        os.kill(call["pid"], signal.SIGKILL)
                    except ProcessLookupError:
                        pass


@pytest.mark.parametrize("startup_flag", [None, "--no-backend-start", "--reuse-existing"])
def test_launch_modes_share_the_authenticated_tunnel(tmp_path: Path, startup_flag: str | None) -> None:
    environment, _, project = _offline_environment(tmp_path, "online")
    environment.update(FAKE_PI_WAIT_FOR_READY="1", FAKE_CURRENT_BACKEND="qwen38")

    options = [startup_flag] if startup_flag else []
    result = subprocess.run(
        [str(RADIANCE_LAUNCHER), *options, "--no-install", "--session", "last"],
        cwd=project, env=environment, capture_output=True, text=True, timeout=15, check=False,
    )

    assert result.returncode == 0, result.stderr
    invocation = json.loads(Path(environment["FAKE_PI_INVOCATION"]).read_text(encoding="utf-8"))
    if startup_flag:
        assert invocation["connection"]["state"] in {"offline", "checking"}
    else:
        assert invocation["connection"]["state"] == "ready"
    ready = invocation["connection_after_wait"]
    assert ready["state"] == "ready"
    assert ready["local_port"] == int(invocation["environment"]["QWEN_RADIANCE_LOCAL_PORT"])
    calls = [
        json.loads(line)
        for line in Path(environment["FAKE_SSH_CALLS"]).read_text(encoding="utf-8").splitlines()
    ]
    assert [call["kind"] for call in calls] == ["current-backend", "preflight", "authenticate-backend", "tunnel", "warmup"]
    backend_args = calls[2]["arguments"]
    assert backend_args[backend_args.index("--") + 6] == "1"
    tunnel = calls[3]
    assert tunnel["parent_pid"] == ready["supervisor_pid"]
    assert tunnel["parent_pid"] == invocation["parent_pid"]
    assert not _same_process_alive(tunnel["pid"], tunnel["start_ticks"])
    assert not _same_process_alive(ready["supervisor_pid"], ready["supervisor_start_ticks"])


@pytest.mark.parametrize("restart_model, backend_mode, print_mode", [
    (None, "online", False), ("legacy", "online", False), ("qwen38", "online", False), ("qwen4", "online", False),
    ("other", "online", False), ("qwen4-reexec", "online", False), (None, "transport-stalled", False),
    (None, "other-model-active", False), (None, "gpu-busy", False),
    (None, "backend-free", False), (None, "online", True),
])
def test_normal_launch_returns_the_terminal_and_pis_exit_status(tmp_path, restart_model, backend_mode, print_mode):
    environment, home, project = _offline_environment(tmp_path, backend_mode)
    launcher = RADIANCE_LAUNCHER
    replace_supervisor = restart_model == "qwen4-reexec"
    if replace_supervisor:
        restart_model = "qwen4"
        environment["COHERENCE_PI_CLIENT_ROOT"] = str(pi_client_root())
        # Change only a private launcher copy while the first Pi child runs.
        launcher = tmp_path / "supervisor/scripts" / RADIANCE_LAUNCHER.name
        launcher.parent.mkdir(parents=True)
        shutil.copy2(RADIANCE_LAUNCHER, launcher)
        for sibling in RADIANCE_LAUNCHER.parent.iterdir():
            if sibling.is_file() and sibling.name != launcher.name:
                (launcher.parent / sibling.name).symlink_to(sibling)
        environment["REEXEC_PROOF"] = str(tmp_path / "restarted")
    session = project / "saved chat.jsonl"
    session.write_text('{"type":"session","id":"synthetic-restart"}\n')
    environment.update(FAKE_PI_RESTART=restart_model or "", FAKE_PI_SESSION=str(session),
                       FAKE_PI_BACKGROUND="0" if print_mode else "1")
    if restart_model:
        node_calls = tmp_path / "model-resolution"
        node = shutil.which("node")
        assert node
        environment.update(FAKE_NODE_CALLS=str(node_calls), REAL_NODE=node)
        _write_executable(tmp_path / "bin/node", """\
#!/usr/bin/env python3
import os
from pathlib import Path
import sys

if len(sys.argv) > 1 and Path(sys.argv[1]).name == "pi-session-launch-model.mjs":
    with Path(os.environ["FAKE_NODE_CALLS"]).open("a") as trace:
        trace.write("resolve\\n")
os.execv(os.environ["REAL_NODE"], sys.argv)
""")
        current = home / ".local/share/qwen-r9700/pi/desktop/current"
        previous = current.resolve(strict=True)
        checkout = Path(environment["PI_WINDOWS_SSH_TOOLS_ROOT"])
        original = (checkout / "index.mjs").read_bytes()
        updated = original + b"\n// Windows tool edited while Pi was open.\n"
    _write_executable(
        tmp_path / "bin" / "pi",
        """\
#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys
import time
if sys.argv[1:] == ["--version"]:
    print(os.environ["FAKE_PI_VERSION"])
    sys.exit(0)
assert os.tcgetpgrp(0) == os.getpgrp()
assert os.environ["QWEN_PI_BACKGROUND_BACKEND"] == os.environ["FAKE_PI_BACKGROUND"]
restart = os.environ["FAKE_PI_RESTART"]
model = {
    "qwen38": {"provider": "qwen-r9700", "id": "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate"},
    "qwen4": {"provider": "qwen4-r9700", "id": "qwen4-35b-a3b-uncensored"},
    "other": {"provider": "custom", "id": "vendor/model"},
}.get(restart)
restore = os.environ.get("QWEN_PI_RESTART_RESTORE")
if restore:
    record = json.loads(Path(restore).read_text())
    assert os.environ["QWEN_PI_STARTUP_BACKEND"] == ("qwen38" if restart == "legacy" else restart)
    expected = {"session": os.environ["FAKE_PI_SESSION"], "draft": "synthetic input"}
    if model:
        expected["model"] = model
        # Pi parses the last associated provider/model values.
        assert [sys.argv[i + 1] for i, arg in enumerate(sys.argv) if arg == "--provider"] == [model["provider"]]
        assert [sys.argv[i + 1] for i, arg in enumerate(sys.argv) if arg == "--model"][-1] == f'{model["provider"]}/{model["id"]}'
    assert record == expected
    assert sys.argv[sys.argv.index("--session") + 1] == record["session"]
    assert "startup prompt" not in sys.argv and "--name" not in sys.argv
    windows_extension = next(Path(arg) for arg in sys.argv if arg.endswith("/qwen-windows-ssh.ts"))
    assert not windows_extension.with_name("windows-ssh-transport.mjs").exists()
    assert (Path(os.environ["PI_WINDOWS_SSH_TOOLS_ROOT"]) / "index.mjs").read_bytes().endswith(
        b"// Windows tool edited while Pi was open.\\n"
    )
    # Even an unchanged launcher re-execs. The Linux process ID is preserved.
    cmd = Path(f"/proc/{os.getppid()}/cmdline").read_bytes().split(b"\\x00")
    assert cmd[-3:-1] == [b"--session", os.fsencode(record["session"])]
    if model:
        assert b"--model" not in cmd and b"--" not in cmd
    else:
        # Old restart records without a model must retain the explicit CLI choice.
        assert b"--model" in cmd
    assert "QWEN_PI_SUPERVISOR_RESTORE" not in os.environ
    Path(restore).unlink()
    print("PTY_PI_RESTARTED", flush=True)
    sys.exit(7)
state = Path(os.environ["QWEN_RADIANCE_CONNECTION_STATE"])
current = json.loads(state.read_text())
mode = os.environ["FAKE_BACKEND_MODE"]
if mode == "transport-stalled":
    assert current["state"] != "ready"
if os.environ["FAKE_PI_BACKGROUND"] == "0":
    assert current["state"] == "ready"
print("PTY_PI_READY", flush=True)
draft = sys.stdin.readline().strip()
assert draft == "synthetic input"
deadline = time.monotonic() + 5
while time.monotonic() < deadline:
    current = json.loads(state.read_text())
    if mode == "online" and current["state"] == "ready":
        break
    if mode == "transport-stalled" and Path(os.environ["FAKE_SSH_CALLS"]).exists():
        break
    if mode in ("other-model-active", "gpu-busy", "backend-free") and "next_retry_at_unix_ms" in current:
        assert current["state"] == "offline"
        break
    time.sleep(.01)
else:
    raise AssertionError(current)
if restart:
    assert "startup prompt" in sys.argv
    if restart == "other":
        models_path = Path(os.environ["PI_CODING_AGENT_DIR"]) / "models.json"
        registry = json.loads(models_path.read_text())
        registry["providers"]["custom"] = {
            "api": "openai-completions", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "fixture",
            "models": [{"id": model["id"], "name": "Fixture model"}],
        }
        models_path.write_text(json.dumps(registry))
    request = Path(os.environ["QWEN_PI_RESTART_REQUEST"])
    descriptor = os.open(request, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        record = {"session": os.environ["FAKE_PI_SESSION"], "draft": draft}
        if model:
            record["model"] = model
        json.dump(record, stream)
    sys.exit(0)
sys.exit(7)
""",
    )
    pid, master = pty.fork()
    if pid == 0:
        os.chdir(project)
        arguments = [str(launcher), "--no-install", "--", "--model", QWEN38_MODEL]
        if restart_model:
            arguments += ["--name", "Startup name", "startup prompt"]
        if print_mode:
            arguments += ["--print", "startup prompt"]
        os.execve(launcher, arguments, environment)
    output = b""
    typed = False
    status = None
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    output += os.read(master, 4096)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
            if not typed and b"PTY_PI_READY" in output:
                if restart_model:
                    (checkout / "index.mjs").write_bytes(updated)
                    if replace_supervisor:
                        source = launcher.read_text().replace("    sys.exit(main())",
                            '    Path(os.environ["REEXEC_PROOF"]).write_text(str(os.getpid()))\n    sys.exit(main())')
                        launcher.write_text(source)
                os.write(master, b"synthetic input\n")
                typed = True
            child, result = os.waitpid(pid, os.WNOHANG)
            if child:
                status = result
                break
        assert typed, output.decode(errors="replace")
        assert status is not None and os.waitstatus_to_exitcode(status) == 7, output.decode(errors="replace")
        assert (b"PTY_PI_RESTARTED" in output) == bool(restart_model)
        if restart_model:
            if replace_supervisor:
                assert Path(environment["REEXEC_PROOF"]).read_text() == str(pid)
                assert not list((tmp_path / "runtime").glob("pi-supervisor-*"))
            assert current.resolve() == previous
            assert (checkout / "index.mjs").read_bytes() == updated
            assert node_calls.read_text().splitlines() == ["resolve"] * (1 if restart_model in {"qwen38", "qwen4"} else 2)
        calls = [json.loads(line) for line in Path(environment["FAKE_SSH_CALLS"]).read_text().splitlines()]
        kinds = [call["kind"] for call in calls]
        if backend_mode == "online":
            assert kinds == ["preflight", "authenticate-backend", "tunnel", "warmup"]
        elif backend_mode == "transport-stalled":
            assert kinds == ["preflight"]
        else:
            assert kinds == ["preflight", "authenticate-backend"]
            args = calls[1]["arguments"]
            assert args[args.index("--") + 6] == "1"
        if not print_mode:
            assert all("BatchMode=yes" in call["arguments"] for call in calls)
    finally:
        os.close(master)
        if status is None:
            os.kill(pid, signal.SIGTERM)
            os.waitpid(pid, 0)


@pytest.mark.parametrize("override", [False, True])
def test_optional_tool_checkouts_are_discovered_on_each_launch(tmp_path, override):
    env, home, project = _offline_environment(tmp_path, "transport-offline")
    for key in ("PI_WINDOWS_SSH_TOOLS_ROOT", "PI_TOOLS_ROOT", "QWEN_PI_SEARCH_TOOLS_ROOT",
                "QWEN_PI_SEARCHTOOL_EXTENSION", "QWEN_PI_SESSION_SEARCH_EXTENSION"):
        env.pop(key, None)
    tools = home / "Dev"
    if override:
        tools = tmp_path / "specific tools"
        env["PI_TOOLS_ROOT"] = str(tools)

    def extensions():
        args = [str(RADIANCE_LAUNCHER.with_name("pi-radiance-launch-helper")),
                "--prepare-local", "--no-install", "--no-backend-start", "--remote", "ai",
                "--local-port", "8012", "--connection-state", str(tmp_path / "connection.json")]
        launch = json.loads(subprocess.check_output(args, cwd=project, env=env, timeout=15))
        return [Path(path) for flag, path in pairwise(launch["argv"]) if flag == "--extension"]

    before = extensions()
    assert not any(path.name == "qwen-windows-ssh.ts" for path in before)
    entries = [
        "pi-session-search/session-search/index.mjs", "pi-archive-search/archive-search/index.mjs",
        "pi-web-tools/web-search/index.ts", "pi-youtube-tools/index.mjs",
        "pi-formal-english-audit/src/formal_english_audit/assets/formal-english-audit.ts",
    ]
    for rel in [*entries, "pi-session-search/session-search/worker.mjs",
                "pi-session-search/session-search/transcript-index.mjs", "pi-archive-search/archive-search/query.py",
                "pi-windows-tools/index.mjs"]:
        path = tools / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("// Synthetic module")
    after = extensions()
    for entry in entries:
        assert after.count(tools / entry) == 1
    assert sum(path.name == "qwen-windows-ssh.ts" for path in after) == 1
    assert tools / "pi-windows-tools/index.mjs" not in after  # Imported by the Pi adapter.
    tools.rename(tmp_path / "removed tools")
    assert extensions() == before
