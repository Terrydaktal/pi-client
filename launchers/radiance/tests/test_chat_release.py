"""Exercise release selection using a disposable profile and the installed SDK."""

import json
import os
from pathlib import Path
import runpy
import subprocess

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


def test_chat_verification_key_tracks_the_tests_and_verifier(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(SCRIPTS))
    key = runpy.run_path(str(SCRIPTS / "install-pi-client-profile"))["chat_verification_key"]
    sdk = tmp_path / "sdk.json"
    inputs = [sdk, tmp_path / "scripts/verify-chat-compatibility.mjs",
              tmp_path / "tests/test_pi_restart_control.py", tmp_path / "tests/test_chat_parity.mjs"]
    for path in inputs:
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"original")
    before = key(tmp_path, b"profile", sdk)
    for path in inputs:
        path.write_bytes(b"modified")
        assert key(tmp_path, b"profile", sdk) != before
        path.write_bytes(b"original")
    assert key(tmp_path, b"profile", sdk) == before
    (tmp_path / "tests/test_future.mjs").touch()
    assert key(tmp_path, b"profile", sdk) != before


@pytest.mark.skipif("QWEN_TEST_PI_ROOT" not in os.environ, reason="requires the built Pi SDK")
def test_new_model_passes_and_regression_preserves_last_good_profile(tmp_path, monkeypatch, capfd):
    monkeypatch.syspath_prepend(str(SCRIPTS))
    module = runpy.run_path(str(SCRIPTS / "install-pi-client-profile"))
    sources, helpers = module["source_inventory"]()
    desktop = tmp_path / "desktop"
    (desktop / "releases").mkdir(parents=True)
    sdk = Path(os.environ["QWEN_TEST_PI_ROOT"]).resolve()
    version = json.loads(sources["integrations/pi/client-manifest.json"][0])["sdk"]["version"]
    catalog = "integrations/pi/managed-chats.json"
    data, mode = sources[catalog]
    entries = json.loads(data)
    future = json.loads(data)["glimmer"]
    future.update(engine="future.engine", provider="future-chat", label="Future model", speculativeDecoding=False)
    future["preset"]["models"][0]["id"] = "future-model"
    future.setdefault("limitations", {})["speculativeDecoding"] = "No draft model is installed."
    entries["future"] = future
    sibling = json.loads(data)["glimmer"]
    sibling.update(provider="sibling-chat", label="Another model on the same engine")
    sibling["preset"]["models"][0]["id"] = "sibling-model"
    entries["sibling"] = sibling
    standalone = json.loads(data)["glimmer"]
    standalone.update(engine="summary.engine", provider="standalone-chat", label="No prefill progress", promptProgress=False)
    standalone["preset"]["models"][0]["id"] = "standalone-model"
    entries["standalone"] = standalone
    sources[catalog] = (json.dumps(entries).encode(), mode)
    good = module["publish"](desktop, sources, helpers)
    assert not (desktop / ".chat-verified").exists()
    (tmp_path / version).symlink_to(sdk.parents[1], target_is_directory=True)
    module["publish"](desktop, sources, helpers, verified_release=good)
    assert (desktop / ".chat-verified").is_file()
    assert (desktop / "current").resolve() == good

    # A silently skipped continuation still produces a perfectly valid summary.
    # Block that regression for new workers before activating either transport.
    name = "integrations/pi/qwen-stock-compaction.mjs"
    data, mode = sources[name]
    bad = data.replace(b"const streamed = ", b'const streamed = profile.managedBackend !== "future" && ')
    assert bad != data
    sources[name] = (bad, mode)
    with pytest.raises(subprocess.CalledProcessError):
        module["publish"](desktop, sources, helpers)
    assert "managed /compact future warm" in capfd.readouterr().err
    assert (desktop / "current").resolve() == good
    sources[name] = (data, mode)

    # The profile still claims full telemetry, but drops a counter in the real
    # stream handler. Metadata verification alone would accept this release.
    name = "integrations/pi/qwen-progress.mjs"
    data, mode = sources[name]
    bad = data.replace(b"continuous_usage_stats: true", b"continuous_usage_stats: false")
    assert bad != data
    sources[name] = (bad, mode)
    with pytest.raises(subprocess.CalledProcessError):
        module["publish"](desktop, sources, helpers)
    assert "required checks did not pass" in capfd.readouterr().err
    assert (desktop / "current").resolve() == good
