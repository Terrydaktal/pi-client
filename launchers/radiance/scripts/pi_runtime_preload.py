"""Overlap importing the managed Pi SDK with local restart preparation."""

import json
import os
import re
import shutil
import socket
import stat
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).with_name("pi-restart-preload.mjs")
# Only launcher data read after the pinned SDK's static imports have finished.
LATE_ENVIRONMENT = {
    "QWEN_PI_RESTART_RESTORE",
    "QWEN_PI_STARTUP_BACKEND",
    "QWEN_PI_STARTUP_FROM_RESIDENT",
    "QWEN_PI_STARTUP_IF_IDLE",
    "QWEN_PI_BUILD_PROFILE_FILES",
    "QWEN_PI_SERVICE_PROFILES",
}


def runtime_identity(cli, environment):
    """Return an identity only for the launcher-managed Node installation."""
    link = Path(environment.get("HOME", Path.home())) / ".local/bin/pi"
    if Path(cli) != link or not link.is_symlink():
        return None
    install = link.parent.parent / "share/qwen-r9700/pi"
    try:
        entry = link.resolve(strict=True)
        version, node_modules, scope, package, *entry_point = entry.relative_to(install).parts
    except (OSError, ValueError):
        return None
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or (node_modules, scope, package) != (
        "node_modules", "@earendil-works", "pi-coding-agent"
    ) or entry_point not in (["dist", "cli.js"], ["dist", "bundle", "cli.js"]):
        return None
    npm_package = install / version / node_modules / scope / package
    node = shutil.which("node", path=environment.get("PATH", os.defpath))
    if not node:
        return None
    tracked = (Path(node).resolve(strict=True), entry, entry.with_name("main.js"), npm_package / "coherence-build.json")
    versions = []
    for path in tracked:
        try:
            info = path.lstat()
        except OSError:
            return None
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o022:
            return None
        versions.append((info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns))
    return node, entry, versions


class PreloadedPi:
    def __init__(self, cli, environment, tty):
        self.environment = environment
        self.identity = runtime_identity(cli, environment)
        self.process = None
        self.channel = None
        if self.identity is None:
            return
        node, entry, _ = self.identity
        self.channel, child = socket.socketpair()
        try:
            with child:
                self.process = subprocess.Popen(
                    [node, SCRIPT, cli, entry, str(child.fileno())],
                    env=environment, stdin=tty, pass_fds=(child.fileno(),),
                )
        except OSError:
            self.close()
            raise

    def activate(self, argv, environment):
        if self.process is None or self.process.poll() is not None:
            return None
        changes = {
            key: environment.get(key)
            for key in environment.keys() | self.environment.keys()
            if environment.get(key) != self.environment.get(key)
        }
        if changes.keys() - LATE_ENVIRONMENT:
            return None
        try:
            if runtime_identity(argv[0], environment) != self.identity:
                return None
            self.channel.settimeout(2)
            request = json.dumps({"args": argv[1:], "environment": changes}).encode()
            self.channel.sendall(len(request).to_bytes(4, "big") + request)
            if self.channel.recv(1) != b"1" or runtime_identity(argv[0], environment) != self.identity:
                return None
            self.channel.sendall(b"\x01")
        except (OSError, RuntimeError):
            return None
        pi, self.process = self.process, None
        return pi

    def close(self):
        if self.channel is not None:
            self.channel.close()
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
