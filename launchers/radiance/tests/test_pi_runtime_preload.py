"""Exercise the restart SDK process through its real private launch channel."""

import json
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
try:
    from pi_runtime_preload import PreloadedPi
finally:
    sys.path.pop(0)


@pytest.fixture(params=[("0.84.2", "dist/cli.js"), ("1.8.0", "dist/bundle/cli.js")])
def managed_runtime(tmp_path, request):
    base = tmp_path / ".local"
    version, entry_point = request.param
    package = base / f"share/qwen-r9700/pi/{version}/node_modules/@earendil-works/pi-coding-agent"
    entry = package / entry_point
    entry.parent.mkdir(parents=True)
    (package / "coherence-build.json").touch()
    (package / "package.json").write_text('{"type":"module"}')
    (entry.parent / "main.js").write_text(
        'import fs from "node:fs"; fs.writeFileSync(process.env.STARTUP_PROBE, "imported");'
    )
    entry.write_text(
        'import "./main.js"; console.log(JSON.stringify([process.argv.slice(2), process.env.QWEN_PI_RESTART_RESTORE]));'
    )
    link = base / "bin/pi"
    link.parent.mkdir()
    link.symlink_to(entry)
    return str(link), {**os.environ, "HOME": str(tmp_path), "STARTUP_PROBE": str(tmp_path / "imported")}, entry


def test_preloads_before_activation_and_receives_exact_arguments(managed_runtime, capfd):
    link, environment, _ = managed_runtime
    prepare = PreloadedPi(link, environment, None)
    try:
        imported = Path(environment["STARTUP_PROBE"])
        deadline = time.monotonic() + 4
        while not imported.exists() and prepare.process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.01)
        assert imported.read_text() == "imported"
        assert capfd.readouterr().out == ""
        child = prepare.activate([link, "--session", "/saved/chat with π.jsonl"], {
            **environment, "QWEN_PI_RESTART_RESTORE": "/private/restore.json",
        })
        assert child is not None and child.wait(timeout=4) == 0
        assert json.loads(capfd.readouterr().out) == [
            ["--session", "/saved/chat with π.jsonl"], "/private/restore.json",
        ]
    finally:
        prepare.close()


@pytest.mark.parametrize("change", ["environment", "runtime", "broken_import"])
def test_changed_or_unloadable_sdk_falls_back_before_cli(managed_runtime, change, capfd):
    link, environment, entry = managed_runtime
    if change == "broken_import":
        (entry.parent / "main.js").write_text('throw new Error("synthetic import failure");')
    prepare = PreloadedPi(link, environment, None)
    process = prepare.process
    try:
        if change == "environment":
            environment = {**environment, "PI_CODING_AGENT_DIR": "/other/agent"}
        if change == "runtime":
            entry.write_text(entry.read_text() + "\n")
        assert prepare.activate([link, "--session", "/saved/chat.jsonl"], environment) is None
    finally:
        prepare.close()
    assert process.poll() is not None
    assert capfd.readouterr().out == ""
