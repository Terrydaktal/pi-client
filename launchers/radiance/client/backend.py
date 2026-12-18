"""Client for the legacy Qwen3.8 lifecycle operations through aimgr."""

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import time

import worker_http
from aimgr_client import pi_backend_profiles, release, request


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("status", "start", "stop"))
    parser.add_argument("--host", default="ai")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--container")
    parser.add_argument("--abi")
    parser.add_argument("--cache-root")
    args = parser.parse_args()
    reachable = None
    try:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.@-]*", args.host):
            raise ValueError("invalid backend host")
        pins = release()
        for field, value in (("container", args.container), ("data_abi", args.abi), ("cache_root", args.cache_root)):
            if value is not None and pins[field] != value:
                raise ValueError("backend lifecycle is not configured for this deployment")
        profiles = pi_backend_profiles(args.root)["backends"]
        payload = request(profiles, "legacy", "qwen38", operation=args.action)
        reachable = False
        argv = ([sys.executable, worker_http.__file__] if worker_http.available(args.host) else
                ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3",
                 args.host, "~/.local/bin/aimgr", "request"])
        result = subprocess.run(
            argv,
            input=payload, text=True, capture_output=True, timeout=15,
        )
        reachable = result.returncode != 255
        if result.returncode or len(result.stdout) > 65536:
            raise ValueError("aimgr rejected the control request" if reachable else "backend SSH unavailable")
        report = json.loads(result.stdout)
        if not isinstance(report, dict) or report.get("schema") != "urn:coherence:backend-control:v1":
            raise ValueError("unsupported backend response schema")
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        report = {
            "schema": "urn:coherence:backend-control:v1", "state": "unavailable",
            "host_control": {"reachable": reachable, "observed_at": time.time()},
            "issues": ["host_control_unavailable" if reachable is False else "host_status_failed"],
            "error": str(error)[:512],
        }
    print(json.dumps(report))


if __name__ == "__main__":
    main()
