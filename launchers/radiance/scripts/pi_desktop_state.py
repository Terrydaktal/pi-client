"""Keep desktop diagnostics bounded and finish the move after legacy clients exit."""

import fcntl
import os
import re
import stat
import subprocess
import time
from pathlib import Path

from pi_release_retention import owned


TRACE = re.compile(r"pi-(prefix-lineage|cache-preview|tool-cycle)-([1-9][0-9]{0,8})-([a-f0-9]{32})\.jsonl(?:\.1)?")
TUNNEL = re.compile(r"tunnel-([1-9][0-9]{0,4})-(?:[a-z0-9_]{8}|[0-9]{8}T[0-9]{6}Z)\.log")
MAX_AGE = 14 * 86400
KEEP = 8


def expired_logs(directory, desktop, proc, now):
    """Count a trace and its rotation together. Exclude live writers from the quota."""
    if not directory.exists():
        return []
    owned(directory, directory=True)
    groups = {}
    for path in directory.iterdir():
        trace = TRACE.fullmatch(path.name) if directory != desktop else None
        tunnel = TUNNEL.fullmatch(path.name) if directory == desktop else None
        if not trace and not tunnel:
            continue
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o077):
            continue
        if trace:
            kind, pid, key = trace.groups()
            if (proc / pid).exists():
                continue
            identity = (kind, pid, key)
        else:
            lock = desktop / "port-locks" / f"{tunnel[1]}.lock"
            if lock.exists():
                owned(lock)
                with lock.open("rb") as lease:
                    try:
                        fcntl.flock(lease, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    except BlockingIOError:
                        continue
            identity = ("tunnel", path.name, "")
        groups.setdefault(identity, []).append((info.st_mtime, path))

    counts = {}
    expired = []
    for (kind, _, _), files in sorted(groups.items(), key=lambda item: max(item[1]), reverse=True):
        counts[kind] = counts.get(kind, 0) + 1
        if counts[kind] > KEEP or max(files)[0] < now - MAX_AGE:
            expired.extend(path for _, path in files)
    return expired


def legacy_active(proc, previous):
    prefix = b"PI_CODING_AGENT_DIR=" + bytes(previous) + b"/agent-"
    for process in proc.glob("[0-9]*"):
        try:
            if process.stat().st_uid != os.getuid() or (process / "comm").read_bytes().strip() != b"pi":
                continue
            if any(value.startswith(prefix) for value in (process / "environ").read_bytes().split(b"\0")):
                return True
        except (FileNotFoundError, ProcessLookupError):
            continue
    return False


def maintain(home, proc=Path("/proc")):
    base = home / ".local/state/pi-client"
    desktop = base / "desktop"
    old = base.parent / "qwen-r9700"
    previous = old / "pi-remote/radiance-public-clean-candidate"
    owned(base, directory=True)
    owned(desktop, directory=True)
    # Serialize concurrent window launches without blocking Pi startup.
    fd = os.open(base, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        now = time.time()
        stale = expired_logs(desktop, desktop, proc, now)
        diagnostics = base / "diagnostics"
        if previous.is_symlink() and previous.readlink() == desktop:
            owned(old, directory=True)
            owned(previous.parent, directory=True)
            legacy = old / "diagnostics"
            if legacy_active(proc, previous):
                stale.extend(expired_logs(legacy, desktop, proc, now))
            else:
                # Old extensions require a direct, canonical tool archive. New ones
                # resolve it on each operation, so the directory can move intact.
                archive = old / "pi-tool-results"
                if archive.exists():
                    owned(archive, directory=True)
                    target = base / archive.name
                    if os.path.lexists(target):
                        raise ValueError("both Pi tool archives exist")
                    archive.rename(target)
                if legacy.exists():
                    owned(legacy, directory=True)
                    diagnostics.mkdir(mode=0o700, exist_ok=True)
                    owned(diagnostics, directory=True)
                    for path in legacy.iterdir():
                        target = diagnostics / path.name
                        if TRACE.fullmatch(path.name) and not os.path.lexists(target):
                            owned(path)
                            path.rename(target)
                stale.append(previous)
        stale.extend(expired_logs(diagnostics, desktop, proc, now))
        for start in range(0, len(stale), 200):
            subprocess.run([home / ".local/bin/trash", "--", *stale[start:start + 200]],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True)
    finally:
        os.close(fd)
