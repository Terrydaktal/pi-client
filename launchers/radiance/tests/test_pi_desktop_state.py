import fcntl
import os
import time
from pathlib import Path
from unittest.mock import Mock

import pytest


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts"))
    import pi_desktop_state as state

    base = tmp_path / ".local/state/pi-client"
    (base / "desktop/port-locks").mkdir(parents=True)
    (base / "diagnostics").mkdir()
    proc = tmp_path / "proc"
    proc.mkdir()
    trash = Mock()
    monkeypatch.setattr(state.subprocess, "run", trash)
    return state, base, proc, trash


def test_trace_retention_preserves_active_pairs_and_unrelated_files(store, tmp_path):
    state, base, proc, trash = store
    root = base / "diagnostics"
    now = time.time()
    (proc / "99").mkdir()
    paths = []
    for number in range(11):
        path = root / f"pi-prefix-lineage-{number + 1}-{'a' * 32}.jsonl"
        path.touch(mode=0o600)
        os.utime(path, (now, now - number))
        paths.append(path)
    rotated = root / (paths[-1].name + ".1")
    rotated.touch(mode=0o600)
    os.utime(rotated, (now, now - 55))
    for path in (root / "unknown.jsonl", root / f"pi-tool-cycle-99-{'b' * 32}.jsonl"):
        path.touch(mode=0o600)
        os.utime(path, (now, now - state.MAX_AGE - 100))
    (root / f"pi-tool-cycle-28-{'b' * 32}.jsonl").symlink_to(path)
    state.maintain(tmp_path, proc)
    args = trash.call_args.args[0]
    assert args[:2] == [tmp_path / ".local/bin/trash", "--"]
    assert set(args[2:]) == {*paths[8:], rotated}


def test_expiry_protects_leased_tunnel_and_defers_on_trash_failure(store, tmp_path):
    state, base, proc, trash = store
    log = base / "desktop/tunnel-8020-123456ab.log"
    log.touch(mode=0o600)
    os.utime(log, (1, 1))
    with (base / "desktop/port-locks/8020.lock").open("w") as lease:
        fcntl.flock(lease, fcntl.LOCK_EX)
        state.maintain(tmp_path, proc)
        trash.assert_not_called()
    trash.side_effect = FileNotFoundError
    with pytest.raises(FileNotFoundError):
        state.maintain(tmp_path, proc)
    assert log.is_file()


def test_migration_waits_for_the_last_legacy_agent(store, tmp_path):
    state, base, proc, trash = store
    old = base.parent / "qwen-r9700"
    previous = old / "pi-remote/radiance-public-clean-candidate"
    previous.parent.mkdir(parents=True)
    previous.symlink_to(base / "desktop")
    archive = old / "pi-tool-results"
    archive.mkdir()
    inode = archive.stat().st_ino
    (proc / "42").mkdir()
    (proc / "42/comm").write_text("pi\n")
    (proc / "42/environ").write_bytes(b"PI_CODING_AGENT_DIR=" + bytes(previous) + b"/agent-8012\0")
    state.maintain(tmp_path, proc)
    assert archive.is_dir()
    trash.assert_not_called()
    (proc / "42").rename(tmp_path / "exited")
    state.maintain(tmp_path, proc)
    assert (base / archive.name).stat().st_ino == inode
    assert trash.call_args.args[0][2:] == [previous]
