"""Publish versioned desktop releases and safely retire previously selected builds."""

import fcntl
import json
import os
import re
import stat
import subprocess
from contextlib import ExitStack
from pathlib import Path


def owned(path, *, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if (not kind(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022
            or path.resolve(strict=True) != path):
        raise ValueError(f"unsafe Pi retention path: {path}")


def live_references(receipts, proc=Path("/proc")):
    """Include startup, pinned launch arguments and loaded extensions, even after a profile refresh."""
    paths = set()
    for process in proc.glob("[0-9]*"):
        try:
            if process.stat().st_uid != os.getuid():
                continue
            comm = (process / "comm").read_text(errors="replace").strip()
            args = (process / "cmdline").read_bytes().split(b"\0")
            if comm != "pi" and not any(b"pi-remote-qwen" in a or b"pi-coding-agent/" in a
                                        or b"pi-radiance-launch-helper" in a for a in args[:3]):
                continue
            for arg in args:
                value = arg.partition(b"=")[2] if arg.startswith(b"--") else arg
                if value.startswith(b"/"):
                    paths.add(Path(os.fsdecode(value)))
            env = dict(item.split(b"=", 1) for item in (process / "environ").read_bytes().split(b"\0")
                       if b"=" in item)
            stage = env.get(b"QWEN_PI_STAGED_ROOT")
            if stage:
                paths.add(Path(os.fsdecode(stage)))
            if comm != "pi" and not any(b"pi-coding-agent/" in a for a in args[:3]):
                continue
            ticks = (process / "stat").read_text().rsplit(")", 1)[1].split()[19]
        except (ProcessLookupError, FileNotFoundError):
            continue
        receipt = receipts / f"{process.name}-{ticks}.json"
        if not stage and not receipt.exists():
            continue  # Stock Pi has no managed desktop profile.
        owned(receipt)
        record = json.loads(receipt.read_text())
        if (str(record["pid"]), str(record["start_ticks"])) != (process.name, ticks):
            raise ValueError("Pi startup receipt does not match its process")
        paths.add(Path(record["entry_point"]))
        paths.update(map(Path, record["running"]["extensions"]))
    return paths


def runtime_ok(root):
    owned(root, directory=True)
    owned(root / "install", directory=True)
    entry = (root / "bin/pi").resolve(strict=True)
    if not entry.is_relative_to(root / "install") or not entry.is_file() or not os.access(entry, os.X_OK):
        raise ValueError(f"invalid Pi release: {root}")


def publish_stage(stage):
    """Name an unselected build from its receipts, keeping the manifest's path depth."""
    runtime_ok(stage)
    owned(stage / "bin", directory=True)
    entry = stage / "bin/pi"
    if not stage.name.startswith(".stage-") or not entry.is_symlink():
        raise ValueError("expected a staged desktop build")
    relative = entry.resolve(strict=True).relative_to(stage)
    runtime = stage / "install" / relative.parts[1]
    package = runtime / "node_modules/@earendil-works/pi-coding-agent"
    version = (runtime / "BUILD-VERSION").read_text().strip()
    if (not re.fullmatch(re.escape(runtime.name) + r"-fork[0-9]+\.[0-9]+\.[0-9]+-[0-9]+", version)
            or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", runtime.name)
            or json.loads((runtime / "BUILD-VERSION.json").read_text())["build_version"] != version
            or json.loads((runtime / "pi-source-build.json").read_text())["fork_version"] != version
            or json.loads((package / "coherence-build.json").read_text())["fork_version"] != version
            or json.loads((package / "package.json").read_text())["piForkVersion"] != version):
        raise ValueError(f"inconsistent Pi version receipts in {stage}")
    destination = stage.parent / version
    if os.path.lexists(destination):
        raise FileExistsError(f"Pi release already exists: {destination}")
    # The installer checks the exact absolute target on subsequent runs.
    pending = entry.with_name(".pi-pending")
    pending.symlink_to(destination / relative)
    pending.replace(entry)
    stage.rename(destination)
    runtime_ok(destination)
    return destination


def sync_links(home, base, names):
    """Mirror selection history without changing the canonical runtimeRoot."""
    links = [base / "current", base / "previous"]
    for link in links:
        if os.path.lexists(link) and (not link.is_symlink() or link.readlink().parent != Path("releases")):
            raise ValueError(f"refusing to replace {link}")
    for name in names[:2]:
        runtime_ok(base / "releases" / name)
    for link, name in zip(links, names):
        target = Path("releases") / name
        if link.is_symlink() and link.readlink() == target:
            continue
        pending = base / f".{link.name}-{os.getpid()}"
        pending.symlink_to(target)
        pending.replace(link)
    previous = links[1]
    if len(names) == 1 and previous.is_symlink():
        subprocess.run([home / ".local/bin/trash", "--", previous],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True)


def read_history(path):
    if not path.exists():
        return {"releases": [], "legacy": []}
    owned(path)
    data = json.loads(path.read_text())
    for key in ("releases", "legacy"):
        names = data[key]
        if (not isinstance(names, list) or not all(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", n) for n in names)
                or len(names) != len(set(names))):
            raise ValueError("invalid Pi release history")
    return data


def save_history(path, data):
    pending = path.with_name(f".history-{os.getpid()}")
    with pending.open("x") as out:
        json.dump(data, out, indent=2)
        out.write("\n")
    pending.replace(path)


def retain(home, selected, config, receipts):
    base = home / ".local/share/pi-client"
    if selected.parent != base / "releases":
        return
    legacy = base.parent / "qwen-r9700/pi-radiance/releases"
    history = base / "history.json"
    owned(base, directory=True)
    owned(selected.parent, directory=True)
    runtime_ok(selected)
    desktop = selected / "install/desktop"
    profiles = desktop / "releases"
    owned(profiles, directory=True)
    with ExitStack() as locks:
        for lock in (base / ".retention.lock", desktop / ".update.lock"):
            fd = os.open(lock, os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY | os.O_NONBLOCK, 0o600)
            locks.callback(os.close, fd)
            owned(lock)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        owned(config)
        if json.loads(config.read_text())["runtimeRoot"] != str(selected):
            return
        current = (desktop / "current").resolve(strict=True)
        if current.parent != profiles or not re.fullmatch("[0-9a-f]{64}", current.name):
            raise ValueError("invalid current Pi profile")
        owned(current / "profile.json")
        previous = read_history(history)
        names = [selected.name] + [name for name in previous["releases"]
                                   if name != selected.name and (selected.parent / name).exists()]
        old = [name for name in previous["legacy"] if (legacy / name).exists()]
        updated = {"releases": names, "legacy": old}
        sync_links(home, base, names)
        if previous != updated or not history.exists():
            save_history(history, updated)
        # Never infer activation from a timestamp. A new build might still be staging.
        candidates = [selected.parent / name for name in names[2:]] + [legacy / name for name in old]
        for root in candidates:
            runtime_ok(root)
        others = [p for p in profiles.iterdir() if p != current and re.fullmatch("[0-9a-f]{64}", p.name)]
        others.sort(key=lambda p: p.lstat().st_mtime_ns, reverse=True)
        for profile in others[1:]:
            owned(profile / "profile.json")
            candidates.append(profile)
        if not candidates:
            return
        live = live_references(receipts)
        unused = [p for p in candidates if not any(ref.is_relative_to(p) for ref in live)]
        if unused and json.loads(config.read_text())["runtimeRoot"] == str(selected):
            subprocess.run([home / ".local/bin/trash", "--", *unused],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True)
            remaining = {"releases": [n for n in names if (selected.parent / n).exists()],
                         "legacy": [n for n in old if (legacy / n).exists()]}
            if remaining != updated:
                save_history(history, remaining)
