"""Exercise retention with disposable releases and a recording Trash stub."""

import json
from pathlib import Path
from unittest.mock import Mock

import pytest


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts"))
    import pi_release_retention as retention

    base = tmp_path / ".local/share/pi-client"
    releases = base / "releases"
    proc = tmp_path / "proc"
    receipts = tmp_path / "receipts"
    receipts.mkdir()
    config = tmp_path / "client.json"
    trash = Mock()
    monkeypatch.setattr(retention.subprocess, "run", trash)
    live = retention.live_references
    monkeypatch.setattr(retention, "live_references", lambda r: live(r, proc))

    def install(root):
        (root / "bin").mkdir(parents=True)
        (root / "install/desktop/releases").mkdir(parents=True)
        cli = root / "install/cli"
        cli.touch(mode=0o700)
        (root / "bin/pi").symlink_to("../install/cli")
        profile = root / "install/desktop/releases" / ("a" * 64)
        profile.mkdir()
        (profile / "profile.json").write_text("{}")
        (root / "install/desktop/current").symlink_to(profile)
        return root

    def select(name):
        root = releases / name
        config.write_text(json.dumps(dict(runtimeRoot=str(root))))
        retention.retain(tmp_path, root, config, receipts)

    for name in ("first", "second", "third", "unselected"):
        install(releases / name)
    return base, install, select, trash


def test_retire_only_selected_builds_and_handle_rollback(store, tmp_path):
    base, _, select, trash = store
    for name in ("first", "second", "first"):
        select(name)
    trash.assert_not_called()
    select("third")
    assert trash.call_args.args[0] == [tmp_path / ".local/bin/trash", "--", base / "releases/second"]
    assert json.loads((base / "history.json").read_text())["releases"][:2] == ["third", "first"]


def test_links_follow_selection_and_rollback(store):
    base, _, select, _ = store
    select("first")
    assert (base / "current").readlink() == Path("releases/first")
    assert not (base / "previous").is_symlink()
    select("second")
    assert (base / "current").readlink() == Path("releases/second")
    assert (base / "previous").readlink() == Path("releases/first")
    select("first")
    select("first")
    assert (base / "current").readlink() == Path("releases/first")
    assert (base / "previous").readlink() == Path("releases/second")


def test_link_conflict_leaves_history_alone(store):
    base, _, select, trash = store
    select("first")
    (base / "previous").write_text("keep")
    with pytest.raises(ValueError, match="refusing to replace"):
        select("second")
    assert (base / "previous").read_text() == "keep"
    assert (base / "current").readlink() == Path("releases/first")
    assert json.loads((base / "history.json").read_text())["releases"] == ["first"]
    trash.assert_not_called()


def test_publish_checks_receipts_and_retargets_absolute_cli(store):
    import pi_release_retention as retention

    base, _, _, _ = store
    stage = base / "releases/.stage-test"
    runtime = stage / "install/1.8.0"
    package = runtime / "node_modules/@earendil-works/pi-coding-agent"
    package.mkdir(parents=True)
    (stage / "bin").mkdir()
    (package / "cli.js").touch(mode=0o700)
    (stage / "bin/pi").symlink_to(package / "cli.js")
    version = "1.8.0-fork1.4.106-2"
    (runtime / "BUILD-VERSION").write_text(version + "\n")
    (runtime / "BUILD-VERSION.json").write_text(json.dumps(dict(build_version=version)))
    for certificate in (runtime / "pi-source-build.json", package / "coherence-build.json"):
        certificate.write_text(json.dumps(dict(fork_version=version)))
    (package / "package.json").write_text(json.dumps(dict(piForkVersion="wrong")))
    with pytest.raises(ValueError, match="inconsistent"):
        retention.publish_stage(stage)
    (package / "package.json").write_text(json.dumps(dict(piForkVersion=version)))
    destination = stage.parent / version
    destination.mkdir()
    with pytest.raises(FileExistsError):
        retention.publish_stage(stage)
    assert (stage / "bin/pi").is_file()
    destination.rename(stage.parent / "other")
    assert retention.publish_stage(stage) == destination
    assert (destination / "bin/pi").readlink() == destination / package.relative_to(stage) / "cli.js"
    assert (destination / "bin/pi").is_file()


def test_live_legacy_process_and_loaded_profile_survive(store, tmp_path):
    base, install, select, trash = store
    old = install(base.parent / "qwen-r9700/pi-radiance/releases/old")
    (base / "history.json").write_text(json.dumps({"legacy": ["old"], "releases": []}))
    profiles = base / "releases/first/install/desktop/releases"
    for key in ("b", "c", "d"):
        profile = profiles / (key * 64)
        profile.mkdir()
        (profile / "profile.json").write_text("{}")
    pinned = profiles / ("b" * 64)
    process = tmp_path / "proc/41"
    process.mkdir(parents=True)
    (process / "comm").write_text("pi\n")
    (process / "cmdline").write_bytes(b"pi\0")
    (process / "environ").write_bytes(b"QWEN_PI_STAGED_ROOT=" + bytes(old) + b"\0")
    (process / "stat").write_text("41 (pi) " + "0 " * 19 + "89")
    with pytest.raises(FileNotFoundError):
        select("first")
    trash.assert_not_called()
    (tmp_path / "receipts/41-89.json").write_text(json.dumps(dict(
        pid=41, start_ticks=89, entry_point=str(old / "install/cli"),
        running=dict(extensions=[str(pinned / "plugin")]))))
    select("first")
    removed = trash.call_args.args[0][2:]
    assert old not in removed and pinned not in removed
    assert profiles / ("a" * 64) not in removed
    process.rename(tmp_path / "exited")
    select("first")
    assert old in trash.call_args.args[0][2:]


def test_unsafe_history_and_symlink_are_refused(store, tmp_path):
    base, _, select, trash = store
    history = base / "history.json"
    history.write_text(json.dumps({"legacy": ["../escape"], "releases": []}))
    with pytest.raises(ValueError):
        select("first")
    (base / "releases/link").symlink_to(tmp_path)
    history.write_text(json.dumps({"legacy": [], "releases": ["second", "link"]}))
    with pytest.raises(ValueError):
        select("first")
    trash.assert_not_called()


def test_no_permanent_fallback_if_trash_unavailable(store):
    base, _, select, trash = store
    trash.side_effect = FileNotFoundError
    select("first")
    select("second")
    with pytest.raises(FileNotFoundError):
        select("third")
    assert (base / "releases/first/bin/pi").is_file()
