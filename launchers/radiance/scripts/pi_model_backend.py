#!/usr/bin/env python3
"""List, check or switch the configured Pi backends on the shared R9700."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "client"))
import worker_http
from aimgr_client import FLEET_ADAPTER, pi_backend_profiles, request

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
    return pi_backend_profiles(root)


def load_profiles(root=ROOT):
    return load_profile_snapshot(root)["backends"]


def remote_command(target, *, host, start_service=False, if_free=False,
                   control_socket=None, profiles=None, current_timeout=None):
    """Prepare the management call shared by the CLI and Pi supervisor."""
    if profiles is None:
        profiles = load_profiles(ROOT)
    current = target == "current"
    program = request(profiles, "current" if current else "handoff", target,
                      start_service=start_service, if_free=if_free)
    if current:
        timeout = current_timeout or CURRENT_SSH_SECONDS
    elif if_free and profiles[target]["adapter"] == FLEET_ADAPTER:
        timeout = 90
    else:
        timeout = 2 * START_SECONDS + 2 * STOP_SECONDS + 60
    if worker_http.available(host, control_socket):
        return [sys.executable, worker_http.__file__], program, timeout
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
        "~/.local/bin/aimgr", "request",
    ]
    return argv, program, timeout


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", help="current, profiles, or a configured backend")
    parser.add_argument("--host", default="ai")
    parser.add_argument("--unload", action="store_true", help="unload a managed fleet worker")
    parser.add_argument("--start-service", action="store_true")
    parser.add_argument("--start-qwen4", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--if-free", action="store_true")
    parser.add_argument("--control-socket", type=Path)
    parser.add_argument("--timeout", type=float, help="set the SSH deadline for current, in seconds")
    args = parser.parse_args()
    current = args.target == "current"
    if args.unload and (args.target in ("profiles", "current") or args.start_service
                        or args.start_qwen4 or args.if_free or args.control_socket):
        parser.error("--unload requires a single fleet target")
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
        if args.unload:
            if not fleet:
                parser.error("--unload requires a fleet worker")
            if not worker_http.available(args.host):
                raise ValueError("Unloading requires the shared tunnel and an aimgr version with worker controls")
            return worker_http.run(json.loads(request(profiles, "unload", args.target)))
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
        action = "Model unload" if args.unload else "GPU ownership probe" if current else "Model startup" if args.if_free else "Model hand-off"
        print(f"{action} failed: {error}", file=sys.stderr)
        return 2
    if args.if_free and result.returncode in {DEFERRED, GPU_BUSY}:
        return result.returncode
    return 2 if result.returncode else 0


if __name__ == "__main__":
    raise SystemExit(main())
