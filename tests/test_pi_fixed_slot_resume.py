from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "integrations" / "pi" / "qwen-fixed-slot-resume.mjs"
LAUNCHER = ROOT / "scripts" / "pi-remote-qwen"
BACKEND_LAUNCHER = ROOT / "scripts" / "stock-vllm-frozenlock"


def test_snapshot_resume_is_explicit_or_implied_by_a_live47_session() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")
    assert "--snapshot-resume" in source
    assert "stops only one process" in source
    assert "exact live47 identity" in source
    assert "stop_live47_for_snapshot" in source
    assert "snapshot replacement target failed live47 identity check" in source
    assert "prefix-caching 262K full DFlash lane" in source
    assert "live47 backend has prefix caching disabled; refusing to attach" in source
    assert "accepted-path snapshot backend" in source
    assert "QWEN_FIXED_SLOT_TARGET_ONLY_ORACLE=0" in source
    assert "live47 session detected; enabling authenticated snapshot resume" in source
    assert "QWEN_DFLASH2_BEST_FIRST_B7_REQUIRED=1" in source
    assert "QWEN_PI_FIXED_SLOT_RESUME=1" in source
    assert 'fixed_slot_resume_extension="$project_root/integrations/pi/qwen-fixed-slot-resume.mjs"' in source
    assert "expected at least 60298" in source

    # Snapshot mode uses the same accepted DFlash/B7 configuration as ordinary
    # live47; only the authenticated fixed-slot request contract is added.
    backend_source = BACKEND_LAUNCHER.read_text(encoding="utf-8")
    dflash_block = backend_source[backend_source.index("elif [[ $lane == 'dflash' ]]"):]
    assert "QWEN_FIXED_SLOT_SNAPSHOT_EXPORT" in dflash_block
    assert '--speculative-config' in dflash_block

    normal = subprocess.run(
        [str(LAUNCHER), "--dry-run", "--no-install", "--profile", "live47", "--reuse-existing"],
        check=False,
        capture_output=True,
        text=True,
    )
    assert normal.returncode == 0, normal.stderr
    assert "snapshot resume: 0" in normal.stdout
    assert "profile/lane: live47 / dflash" in normal.stdout
    assert "fast path:    1" in normal.stdout
    assert "turbo holdback: 64 tokens (accepted-path compatibility)" in normal.stdout

    # A live47 Pi session is a resume request even when the caller omits the
    # long-form wrapper flag. This prevents the common command-line mistake
    # from silently launching a full 60K cold prefill.
    implied = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--reuse-existing",
            "--session",
            "/tmp/pi-session-placeholder.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert implied.returncode == 0, implied.stderr
    assert "snapshot resume: 1" in implied.stdout
    assert "decoder:       live47 accepted DFlash/B7 snapshot prefix" in implied.stdout

    snapshot = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-resume",
            "--reuse-existing",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert snapshot.returncode == 0, snapshot.stderr
    assert "snapshot resume: 1" in snapshot.stdout
    assert "profile/lane: live47 / dflash" in snapshot.stdout
    assert "public-60298-fixed-slot-corrected-root-v2 / main /" in snapshot.stdout

    # A malformed snapshot must be rejected before the wrapper contacts SSH or
    # starts a model.  This keeps a typo from consuming the GPU for a full
    # backend boot only to fail the transcript contract afterward.
    invalid = subprocess.run(
        [
            str(LAUNCHER),
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-resume",
            "--session",
            "/tmp/qwen-no-such-snapshot-transcript",
            "--local-port",
            "8001",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert invalid.returncode == 2
    assert "snapshot transcript is not a regular file" in invalid.stderr
    assert "checking pi-user@backend.example.invalid" not in invalid.stderr


def test_snapshot_resume_extension_injects_only_the_authenticated_contract() -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const target = {{ model: "qwen3.8-27b-frozenlock", stream: true, messages: [] }};
const ctx = {{ model: {{ provider: "qwen-r9700", api: "openai-completions" }} }};
const first = await handlers.get("before_provider_request")({{ payload: target }}, ctx);
if (target.kv_transfer_params !== undefined) process.exit(10);
if (first !== undefined) process.exit(11);
"""
    disabled = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env={key: value for key, value in os.environ.items() if not key.startswith("QWEN_PI_FIXED_SLOT_")},
    )
    assert disabled.returncode == 0, disabled.stderr

    enabled_harness = f"""
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const payload = {{ model: "qwen3.8-27b-frozenlock", stream: true, messages: [] }};
const ctx = {{ model: {{ provider: "qwen-r9700", api: "openai-completions" }} }};
const result = await handlers.get("before_provider_request")({{ payload }}, ctx);
const cache = result?.kv_transfer_params?.qwen_250k_cache;
if (cache?.branch !== "main" || cache?.mode !== "resume") process.exit(20);
if (cache?.session_id !== "public-60298-fixed-slot-corrected-root-v2") process.exit(21);
if (cache?.manifest_sha256 !== "653c1d9c0d5cee198ded211d25bb1f834c097ab93de581eab30f6ded654450e9") process.exit(22);
if (payload.kv_transfer_params !== undefined) process.exit(23);
const same = await handlers.get("before_provider_request")({{
  payload: {{ ...payload, kv_transfer_params: result.kv_transfer_params }}
}}, ctx);
if (same?.kv_transfer_params?.qwen_250k_cache?.manifest_sha256 !== cache.manifest_sha256) process.exit(24);
let rejected = false;
try {{
  await handlers.get("before_provider_request")({{
    payload: {{ ...payload, kv_transfer_params: {{ qwen_250k_cache: {{ ...cache, branch: "wrong" }} }} }}
  }}, ctx);
}} catch {{ rejected = true; }}
if (!rejected) process.exit(25);
"""
    enabled = os.environ.copy()
    enabled.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "public-60298-fixed-slot-corrected-root-v2",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": "653c1d9c0d5cee198ded211d25bb1f834c097ab93de581eab30f6ded654450e9",
        }
    )
    enabled_result = subprocess.run(
        ["node", "--input-type=module", "--eval", enabled_harness],
        check=False,
        capture_output=True,
        text=True,
        env=enabled,
    )
    assert enabled_result.returncode == 0, enabled_result.stderr
