"""Patched Pi launcher with project-local history and optional SSH transport."""

import fcntl
import hashlib
import json
import os
import re
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from coherence_cli import (
    MODEL,
    ROOT,
    private_directory,
    read_json,
    state_path,
    write_json,
)

sys.path.append(str(ROOT / "scripts"))
from pi_client_source_root import client_source_root, load_client_module


def remote_connection(host, remote_state):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.@-]*", host):
        raise ValueError("invalid SSH host")
    program = "import pathlib,sys; print((pathlib.Path(sys.argv[1]).expanduser()/'connection.json').read_text())"
    command = shlex.join(["python3", "-c", program, remote_state])
    result = subprocess.run(
        ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, command],
        capture_output=True,
        text=True,
        timeout=15,
        check=True,
    )
    return json.loads(result.stdout)


def reserve_port(state):
    directory = state / "ports"
    private_directory(directory)
    for port in range(8012, 8112):
        lock = (directory / str(port)).open("a")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", port))
            return port, lock
        except (BlockingIOError, OSError):
            lock.close()
    raise ValueError("no free forwarding port between 8012 and 8111")


def launch(args, pi_args):
    client_root = client_source_root(ROOT)
    client_dir = client_root / "integrations/pi"
    restart = load_client_module(client_root, "pi_client_restart")
    client_manifest = load_client_module(client_root, "pi_client_manifest").load_client_manifest(client_root)
    sdk = client_manifest["sdk"]
    state = state_path(args.state)
    private_directory(state)
    host = args.ssh or "local"
    connection = (
        remote_connection(host, args.remote_state)
        if args.ssh
        else read_json(state / "connection.json")
    )
    if not re.fullmatch(r"[a-f0-9]{64}", connection["abi"]):
        raise ValueError("invalid backend snapshot identity")
    if connection.get("model") != MODEL:
        raise ValueError("unsupported backend model")
    if not isinstance(connection["port"], int) or not 1 <= connection["port"] <= 65535:
        raise ValueError("invalid backend port")
    runtime = state / "pi"
    binary = state / "bin/pi"
    scripts = ROOT / "scripts"
    client_scripts = client_root / "scripts"
    installed_runtime = runtime / sdk["version"]
    source_builder = client_scripts / "pi-build-from-source"
    source_build = source_builder.exists() or source_builder.is_symlink()
    if source_build:
        entry = installed_runtime / "node_modules" / sdk["package"] / sdk.get("entryPoint", "dist/cli.js")
        verified = (
            binary.is_symlink()
            and binary.readlink() == entry
            and os.access(binary, os.X_OK)
            and not installed_runtime.is_symlink()
            and subprocess.run(
                [
                    str(client_scripts / "pi-build-manifest"),
                    "--source",
                    "--check",
                    "--runtime",
                    str(installed_runtime),
                    "--patch-root",
                    str(client_root),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            ).returncode == 0
        )
    else:
        streaming_renderer = client_scripts / "patch-pi-streaming-render"
        verified = binary.is_file() and subprocess.run(
            [str(streaming_renderer), "--check", str(installed_runtime)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        ).returncode == 0
    if not verified:
        subprocess.run(
            [
                str(scripts / "install-pi-coding-agent"),
                "--install-root",
                str(runtime),
                "--bin-dir",
                str(binary.parent),
            ],
            check=True,
        )
    if not source_build:
        # The renderer alone does not attest the rest of a legacy runtime.
        for patch in sorted(client_scripts.glob("patch-pi-*")):
            if patch != streaming_renderer or not verified:
                subprocess.run([str(patch), "--check", str(installed_runtime)], check=True)
    port, lock, tunnel = connection["port"], None, None
    try:
        if args.ssh:
            # Retry a bind race; lock ownership coordinates multiple Coherence windows.
            for _ in range(5):
                port, lock = reserve_port(state)
                tunnel = subprocess.Popen(
                    [
                        "ssh",
                        "-T",
                        "-N",
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ExitOnForwardFailure=yes",
                        "-o",
                        "ServerAliveInterval=15",
                        "-o",
                        "ServerAliveCountMax=3",
                        "-L",
                        f"127.0.0.1:{port}:127.0.0.1:{connection['port']}",
                        host,
                    ]
                )
                time.sleep(0.15)
                if tunnel.poll() is None:
                    break
                lock.close()
                lock = None
            if tunnel.poll() is not None:
                raise ValueError("SSH tunnel could not start")
        for attempt in range(40):
            try:
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/v1/models", timeout=2
                ) as response:
                    models = json.load(response)
                if MODEL not in [m["id"] for m in models["data"]]:
                    raise ValueError("endpoint advertises another model")
                break
            except OSError:
                if attempt == 39 or (tunnel and tunnel.poll() is not None):
                    raise ValueError(
                        "backend unavailable; run coherence serve on the GPU host"
                    )
                time.sleep(0.2)
        agent = state / "agents" / str(port)
        private_directory(agent)
        model_config = read_json(ROOT / "integrations/pi/models-coherence.json")
        model_config["providers"]["qwen-r9700"]["baseUrl"] = (
            f"http://127.0.0.1:{port}/v1"
        )
        write_json(agent / "models.json", model_config)
        settings_path = agent / "settings.json"
        if not settings_path.exists():
            write_json(
                settings_path,
                {
                    "httpIdleTimeoutMs": 0,
                    "defaultTools": [
                        "read_file",
                        "run_shell_command",
                        "edit_file",
                        "write_file",
                        "search_file_contents",
                        "find_files",
                        "list_directory",
                        "rehydrate_tool_result",
                        "pi_session_search",
                        "manage_task_plan",
                    ],
                },
            )
        telemetry = (
            state
            / "telemetry"
            / hashlib.sha256((host + connection["cache_root"]).encode()).hexdigest()[
                :16
            ]
        )
        private_directory(telemetry)
        private_directory(telemetry / "clients")
        history = Path.cwd() / ".pi/sessions"
        history.mkdir(mode=0o700, parents=True, exist_ok=True)
        search_tools_root = Path(
            os.environ.get("QWEN_PI_SEARCH_TOOLS_ROOT")
            or Path(os.environ.get("PI_TOOLS_ROOT") or "~/Dev") / "pi-session-search"
        ).expanduser()
        session_search_extension = Path(
            os.environ.get("QWEN_PI_SESSION_SEARCH_EXTENSION")
            or search_tools_root / "session-search/index.mjs"
        ).expanduser()
        title_extension = next(
            (name for name in client_manifest["extensions"] if name in {"qwen-running-build-title.ts", "qwen-running-build-title.mjs"}),
            "qwen-running-build-title.mjs",
        )
        extension_paths = [
            client_dir / name
            for name in (
                "qwen-progress.mjs",
                title_extension,
                "qwen-client-commands.mjs",
                "qwen-gpu-temperature.mjs",
                "qwen-tool-output-condense.mjs",
                "qwen-tool-turn-rehydrate.mjs",
            )
        ] + [
            session_search_extension,
        ] + [
            client_dir / name
            for name in (
                "qwen-task-plan.ts",
                "qwen-radiance-compaction.ts",
                "qwen-radiance-cache.mjs",
                "qwen-tool-names.ts",
            )
        ]
        prompt_name = client_manifest["operatingPrompts"]["desktop"]
        if not re.fullmatch(r"prompts/[a-z0-9-]+\.md", prompt_name):
            raise ValueError("invalid desktop Pi operating prompt path")
        command = [
            str(binary),
            "--model",
            f"qwen-r9700/{MODEL}",
            "--session-dir",
            str(history),
            "--no-context-files",
            "--append-system-prompt",
            str(client_dir / prompt_name),
            "--no-extensions",
            "--exclude-tools",
            "read,bash,edit,write,grep,find,ls,powershell",
        ]
        for extension_path in extension_paths:
            command += ["--extension", str(extension_path)]
        if args.search_extension:
            extension = Path(args.search_extension).expanduser().resolve(strict=True)
            command += ["--extension", str(extension)]
        environment = {
            **os.environ,
            "PI_CODING_AGENT_DIR": str(agent),
            "PI_OFFLINE": "1",
            "COHERENCE_PI_CLIENT_ROOT": str(client_root),
            "QWEN_PI_LATEST_LAUNCHER": str(binary),
            "QWEN_PI_RUNNING_RELEASE": "",
            "QWEN_PI_BUILD_PROFILE": str(Path(__file__).resolve()),
            "QWEN_PI_BACKEND_LIFECYCLE": str(ROOT / "integrations/pi/backend-lifecycle.json"),
            "QWEN_RADIANCE_CACHE_HOST": host,
            "QWEN_RADIANCE_CACHE_HELPER": str(ROOT / "scripts/qwen-radiance-cache"),
            "QWEN_RADIANCE_BACKEND_HELPER": str(ROOT / "src/qwen_r9700_lab/radiance_backend.py"),
            "QWEN_RADIANCE_ERROR_REPORT_HELPER": str(ROOT / "src/qwen_r9700_lab/radiance_error_report.py"),
            "QWEN_RADIANCE_CONTAINER": "vllm-coherence",
            "QWEN_RADIANCE_CACHE_ROOT": connection["cache_root"],
            "QWEN_RADIANCE_CACHE_ABI": connection["abi"],
            "QWEN_RADIANCE_LOCAL_PORT": str(port),
            "QWEN_RADIANCE_GPU_TEMPERATURE_STATE": str(telemetry),
            "QWEN_RADIANCE_GPU_TEMPERATURE_HELPER": str(
                ROOT / "scripts/qwen-radiance-gpu-temperature"
            ),
            "QWEN_RADIANCE_SCHEDULER_HELPER": str(
                ROOT / "scripts/qwen-radiance-scheduler-status"
            ),
        }
        print(
            f"Coherence: 127.0.0.1:{port} · snapshot {connection['abi'][:12]} · {connection['head']}",
            flush=True,
        )
        if not (os.isatty(0) and os.isatty(1) and restart.interactive_args([*command[1:], *pi_args])):
            environment.pop(restart.REQUEST_ENV, None)
            environment.pop(restart.RESTORE_ENV, None)
            return subprocess.call([*command, *pi_args], env=environment)
        with tempfile.TemporaryDirectory(prefix="coherence-pi-restart-", dir=state) as directory:
            handoff = restart.RestartHandoff(directory)
            try:
                launch_args = pi_args
                while True:
                    status = subprocess.call([*command, *launch_args], env=handoff.environment(environment))
                    session = handoff.take(status)
                    if session is None:
                        return status
                    launch_args = restart.restart_args(pi_args, session)
            finally:
                if draft := handoff.preserve_draft():
                    print(f"Pi restart draft saved to {draft}", file=sys.stderr)
    finally:
        if tunnel and tunnel.poll() is None:
            tunnel.terminate()
            try:
                tunnel.wait(timeout=5)
            except subprocess.TimeoutExpired:
                tunnel.kill()
                tunnel.wait()
        if lock:
            lock.close()
