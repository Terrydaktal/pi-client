#!/usr/bin/env python3
"""List, check or switch the configured Pi backends on the shared R9700."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANAGER_ROOT = Path(os.environ.get("AIMGR_ROOT", (ROOT / "src").resolve().parent)).resolve()
CURRENT_SSH_SECONDS = 4
STOP_SECONDS = 150
START_SECONDS = 900
INVOCATION_ID = re.compile(r"[0-9a-f]{32}\Z")
DEFERRED = 75
GPU_BUSY = 76
ERRORS = (
    OSError,
    ValueError,
    KeyError,
    TypeError,
    RuntimeError,
    subprocess.SubprocessError,
)


def load_profile_snapshot(root=ROOT):
    sys.path.insert(0, str(ROOT / "src"))
    from qwen_r9700_lab.radiance_backend import pi_backend_profiles

    return pi_backend_profiles(root)


def load_profiles(root=ROOT):
    return load_profile_snapshot(root)["backends"]


def remote_command(target, *, host, start_service=False, if_free=False,
                   control_socket=None, profiles=None, current_timeout=None):
    """Prepare the authenticated SSH call shared by the CLI and Pi supervisor."""
    if profiles is None:
        profiles = load_profiles(ROOT)
    from qwen_r9700_lab.radiance_backend import (
        FLEET_ADAPTER,
        legacy_contract,
        portable_source,
    )

    contract = legacy_contract(ROOT, profiles=profiles)
    current = target == "current"
    managed = host in ("ai", "lewis@ai")
    if managed:
        # Send intent and release pins. No client-provided commands run in the manager.
        program = json.dumps({
            "action": "current" if current else "handoff", "target": target,
            "start_service": start_service, "if_free": if_free,
            "contract": hashlib.sha256(json.dumps(contract, sort_keys=True).encode()).hexdigest(),
            "profiles": hashlib.sha256(json.dumps(profiles, sort_keys=True).encode()).hexdigest(),
        })
    else:
        controller = portable_source()
        helper = (MANAGER_ROOT / "workers/chat_backend.py").read_text()
        if current:
            call = f"helper.current_on_host(backend, {contract!r}, {profiles!r})"
        else:
            call = (
                f"helper.on_host(backend, {contract!r}, {profiles!r}, {target!r}, "
                f"{start_service!r}, {if_free!r})"
            )
        # Load the controller as a module on the model host. The profile and
        # contract arrive on stdin with the source, independent of host installs.
        program = (
            "import types\n"
            "backend = types.ModuleType('radiance_backend')\n"
            f"exec(compile({controller!r}, 'radiance_backend.py', 'exec'), backend.__dict__)\n"
            "helper = types.ModuleType('pi_model_backend')\n"
            "helper.__file__ = '/opt/coherence/scripts/pi_model_backend.py'\n"
            f"exec(compile({helper!r}, 'pi_model_backend.py', 'exec'), helper.__dict__)\n"
            f"raise SystemExit({call})\n"
        )
    if current:
        timeout = current_timeout or CURRENT_SSH_SECONDS
    elif if_free and profiles[target]["adapter"] == FLEET_ADAPTER:
        timeout = 90
    else:
        timeout = 2 * START_SECONDS + 2 * STOP_SECONDS + 60
    argv = [
        "ssh",
        "-T",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=2" if current else "ConnectTimeout=5",
        "-o", "ServerAliveInterval=5",
        "-o", "ServerAliveCountMax=2",
        *(["-o", "StrictHostKeyChecking=yes"] if if_free or current or control_socket else []),
        *(["-o", "ConnectionAttempts=1"] if current else []),
        *(["-S", str(control_socket), "-o", "ProxyCommand=false"] if control_socket else []),
        host,
        *(["~/.local/bin/aimgr", "request"] if managed else ["/usr/bin/python3", "-"]),
    ]
    return argv, program, timeout


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", help="current, profiles, or a configured backend")
    parser.add_argument("--host", default="ai")
    parser.add_argument("--start-service", action="store_true")
    parser.add_argument("--start-qwen4", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--if-free", action="store_true")
    parser.add_argument("--control-socket", type=Path)
    parser.add_argument("--timeout", type=float, help="set the SSH deadline for current, in seconds")
    args = parser.parse_args()
    current = args.target == "current"
    if current and args.if_free:
        parser.error("--if-free requires a target backend")
    if args.timeout is not None and (not current or not 0 < args.timeout <= CURRENT_SSH_SECONDS):
        parser.error(f"--timeout requires current and a positive deadline up to {CURRENT_SSH_SECONDS} seconds")
    if args.start_qwen4 and args.target != "qwen4":
        parser.error("--start-qwen4 requires target qwen4")
    start_service = args.start_service or args.start_qwen4
    if args.control_socket and (not (args.if_free or start_service) or not args.control_socket.is_absolute()):
        parser.error("--control-socket requires --if-free or --start-service and an absolute path")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.@-]*", args.host):
        parser.error("invalid SSH host")

    sys.path.insert(0, str(ROOT / "src"))
    from qwen_r9700_lab.radiance_backend import FLEET_ADAPTER

    try:
        if args.target == "profiles":
            if args.if_free or args.start_service:
                parser.error("profiles cannot change a backend")
            print(json.dumps(load_profile_snapshot()))
            return 0
        profiles = load_profiles(ROOT)
        if not current and args.target not in profiles:
            parser.error(f"unknown backend {args.target!r}; choose from {', '.join(profiles)}")
        fleet = not current and profiles[args.target]["adapter"] == FLEET_ADAPTER
        if start_service and not fleet:
            parser.error("--start-service requires a systemd fleet backend")
        if fleet and args.if_free and not start_service:
            parser.error("--if-free requires --start-service for a systemd fleet backend")

        argv, program, timeout = remote_command(
            args.target,
            host=args.host,
            start_service=start_service,
            if_free=args.if_free,
            control_socket=args.control_socket,
            profiles=profiles,
            current_timeout=args.timeout,
        )
        result = subprocess.run(
            argv,
            input=program,
            text=True,
            timeout=timeout,
            check=False,
        )
    except ERRORS as error:
        action = "GPU ownership probe" if current else "Model startup" if args.if_free else "Model hand-off"
        print(f"{action} failed: {error}", file=sys.stderr)
        return 2
    if args.if_free and result.returncode in {DEFERRED, GPU_BUSY}:
        return result.returncode
    return 2 if result.returncode else 0


if __name__ == "__main__":
    raise SystemExit(main())
