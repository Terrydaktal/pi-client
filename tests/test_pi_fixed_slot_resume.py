from __future__ import annotations

import hashlib
import json
import os
import struct
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "integrations" / "pi" / "qwen-fixed-slot-resume.mjs"
LAUNCHER = ROOT / "scripts" / "pi-remote-qwen"
BACKEND_LAUNCHER = ROOT / "scripts" / "stock-vllm-frozenlock"


def _token_digest(tokens: range) -> str:
    digest = hashlib.sha256()
    digest.update(b"qwen-r9700-token-ids-u32be-v1\x00")
    digest.update(struct.pack(">Q", len(tokens)))
    for token in tokens:
        digest.update(struct.pack(">I", token))
    return digest.hexdigest()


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
    assert "QWEN_DFLASH_D7_C1_DRAFT_GRAPH_REQUIRED=1" in source
    assert "QWEN_PI_FIXED_SLOT_RESUME=1" in source
    assert (
        'fixed_slot_resume_extension="$project_root/integrations/pi/qwen-fixed-slot-resume.mjs"'
        in source
    )
    assert "expected at least 60298" in source
    assert "snapshot mismatch cold-fill; restart it" in source
    assert "QWEN_PI_FIXED_SLOT_PREFIX_SHA256" in source
    assert "snapshot manifest self-authentication failed" in source
    assert 'snapshot_session_id="pi-$session_uuid"' in source
    assert "snapshot branch head keys are invalid" in source
    assert 'selected_manifest = ref.get("manifest_sha256")' in source
    assert "snapshot_manifest_sha256 snapshot_prefix_sha256" in source
    assert "--qualification-no-checkpoint-publish" not in source
    assert "reused live47 backend has the wrong rolling-checkpoint publication mode" in source
    assert "--qualification-snapshot-auth-root" in source
    assert '"$snapshot_auth_root" "$snapshot_session_id" "$snapshot_branch"' in source

    # Snapshot mode uses the same pre-UNIQUE Quest96/D7 configuration as ordinary
    # live47; only the authenticated fixed-slot request contract is added.
    backend_source = BACKEND_LAUNCHER.read_text(encoding="utf-8")
    dflash_block = backend_source[backend_source.index("elif [[ $lane == 'dflash' ]]") :]
    assert "QWEN_FIXED_SLOT_SNAPSHOT_EXPORT" in dflash_block
    assert "--speculative-config" in dflash_block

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
    assert "turbo holdback: disabled" in normal.stdout

    dense = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47-dense",
            "--reuse-existing",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert dense.returncode == 0, dense.stderr
    assert "profile/lane: live47-dense / dflash" in dense.stdout
    assert "snapshot resume: 0" in dense.stdout
    assert "authenticated live47 dense-CK prefill + pre-UNIQUE Quest96/D7" in dense.stdout
    assert "live47-dense default greedy (0/1/1)" in dense.stdout

    # A live47 Pi session is a resume request even when the caller omits the
    # long-form wrapper flag. This prevents the common command-line mistake
    # from silently launching a full 60K cold prefill.
    implied = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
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
    assert "decoder:       live47 pre-UNIQUE Quest96/D7 snapshot prefix" in implied.stdout

    dense_implied = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--profile",
            "live47-dense",
            "--reuse-existing",
            "--session",
            "/tmp/pi-session-placeholder.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert dense_implied.returncode == 0, dense_implied.stderr
    assert "snapshot resume: 1" in dense_implied.stdout
    assert "profile/lane: live47-dense / dflash" in dense_implied.stdout
    assert "authenticated live47 dense-CK prefill + pre-UNIQUE Quest96/D7" in dense_implied.stdout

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

    qualified_auth_root = (
        "/home/example/projects/qwen-r9700/artifacts/qualifications/"
        "dense-ck-private-snapshot-auth-create-only"
    )
    isolated = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-resume",
            "--reuse-existing",
            "--qualification-snapshot-auth-root",
            qualified_auth_root,
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert isolated.returncode == 0, isolated.stderr
    assert f"snapshot auth root: {qualified_auth_root}" in isolated.stdout

    unsafe_auth_root = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-resume",
            "--qualification-snapshot-auth-root",
            "/tmp/not-a-qualified-snapshot-root",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert unsafe_auth_root.returncode == 2
    assert "must be below the remote project qualification root" in unsafe_auth_root.stderr

    partial_override = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-resume",
            "--snapshot-session-id",
            "pi-explicit",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert partial_override.returncode == 2
    assert "override snapshot selection with all three" in partial_override.stderr

    bootstrap = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-bootstrap",
            "--snapshot-session-id",
            "pi-new-compacted-session",
            "--session",
            "/tmp/pi-compacted-session-placeholder.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert bootstrap.returncode == 0, bootstrap.stderr
    assert "snapshot resume: 1" in bootstrap.stdout
    assert "pi-new-compacted-session / main /" in bootstrap.stdout

    bootstrap_with_manifest = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-bootstrap",
            "--snapshot-session-id",
            "pi-new-compacted-session",
            "--snapshot-manifest-sha256",
            "a" * 64,
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert bootstrap_with_manifest.returncode == 2
    assert "accepts only --snapshot-session-id" in bootstrap_with_manifest.stderr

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

    traversal = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-resume",
            "--snapshot-session-id",
            "../wrong",
            "--snapshot-branch",
            "main",
            "--snapshot-manifest-sha256",
            "a" * 64,
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert traversal.returncode == 2
    assert "safe identifier characters" in traversal.stderr


def test_snapshot_preflight_rejects_the_next_immutable_selection_collision() -> None:
    launcher = LAUNCHER.read_text(encoding="utf-8")

    assert "printf -v next_generation '%020d' \"$((generation + 1))\"" in launcher
    assert "generation-$next_generation.json" in launcher
    assert "next immutable snapshot selection already exists" in launcher
    assert "refusing a launch that would crash EngineCore" in launcher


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
        env={
            key: value
            for key, value in os.environ.items()
            if not key.startswith("QWEN_PI_FIXED_SLOT_")
        },
    )
    assert disabled.returncode == 0, disabled.stderr

    enabled_harness = f"""
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 60310 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const payload = {{ model: "qwen3.8-27b-frozenlock", stream: true, messages: [] }};
let aborts = 0;
let shutdowns = 0;
const ctx = {{
  abort() {{ aborts += 1; }},
  shutdown() {{ shutdowns += 1; }},
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
}};
const result = await handlers.get("before_provider_request")({{ payload }}, ctx);
const cache = result?.kv_transfer_params?.qwen_250k_cache;
if (cache?.branch !== "main" || cache?.mode !== "resume") process.exit(20);
if (cache?.session_id !== "public-60298-fixed-slot-corrected-root-v2") process.exit(21);
if (cache?.manifest_sha256 !==
    "653c1d9c0d5cee198ded211d25bb1f834c097ab93de581eab30f6ded654450e9") {{
  process.exit(22);
}}
if (payload.kv_transfer_params !== undefined || aborts !== 0 || shutdowns !== 0) process.exit(23);
const same = await handlers.get("before_provider_request")({{
  payload: {{ ...payload, kv_transfer_params: result.kv_transfer_params }}
}}, ctx);
if (same?.kv_transfer_params?.qwen_250k_cache?.manifest_sha256 !==
    cache.manifest_sha256) process.exit(24);
const rejected = await handlers.get("before_provider_request")({{
  payload: {{
    ...payload,
    kv_transfer_params: {{ qwen_250k_cache: {{ ...cache, branch: "wrong" }} }},
  }}
}}, ctx);
if (rejected.messages?.[0]?.content !== "." || aborts !== 1 || shutdowns !== 1) process.exit(25);
"""
    enabled = os.environ.copy()
    enabled.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "public-60298-fixed-slot-corrected-root-v2",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": (
                "653c1d9c0d5cee198ded211d25bb1f834"
                "c097ab93de581eab30f6ded654450e9"
            ),
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(60_298)),
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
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


def test_snapshot_resume_checkpoint_tracks_the_complete_outgoing_prompt() -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 69929 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const payload = {{ model: "qwen3.8-27b-frozenlock", stream: true, messages: [] }};
const ctx = {{
  abort() {{ process.exit(40); }},
  shutdown() {{ process.exit(41); }},
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
}};
const result = await handlers.get("before_provider_request")({{ payload }}, ctx);
const cache = result?.kv_transfer_params?.qwen_250k_cache;
if (cache?.mode !== "resume_checkpoint") process.exit(42);
if (cache?.manifest_sha256 !== null) process.exit(43);
if (cache?.checkpoint_tokens !== 69929) process.exit(44);
if (cache?.session_id !== "pi-session-test" || cache?.branch !== "main") process.exit(45);
const same = await handlers.get("before_provider_request")({{
  payload: {{ ...payload, kv_transfer_params: result.kv_transfer_params }}
}}, ctx);
if (same?.kv_transfer_params?.qwen_250k_cache?.checkpoint_tokens !== 69929) process.exit(46);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "resume_checkpoint",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "60298",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(60_298)),
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
        }
    )
    environment.pop("QWEN_PI_FIXED_SLOT_MANIFEST_SHA256", None)
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr


def test_snapshot_resume_prefix_mismatch_aborts_before_provider_request() -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
let fetches = 0;
globalThis.fetch = async (url) => {{
  fetches += 1;
  if (!url.endsWith("/tokenize")) process.exit(30);
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 60310 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const payload = {{
  messages: [{{ role: "user", content: "must never reach the provider" }}],
  model: "qwen3.8-27b-frozenlock",
  stream: true,
}};
let aborts = 0;
let shutdowns = 0;
const ctx = {{
  abort() {{ aborts += 1; }},
  shutdown() {{ shutdowns += 1; }},
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
}};
const stopped = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (fetches !== 1 || aborts !== 1 || shutdowns !== 1) process.exit(31);
if (stopped.messages?.[0]?.content !== "." || stopped.max_tokens !== 1) process.exit(32);
if (stopped.kv_transfer_params !== undefined) process.exit(33);
if (JSON.stringify(stopped).includes("must never reach")) process.exit(34);
if (payload.kv_transfer_params !== undefined) process.exit(35);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": "a" * 64,
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": "f" * 64,
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
        }
    )
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr
    assert "prefix digest differs: observed=" in result.stderr
    assert "expected=" in result.stderr
    assert "prompt_tokens=60310; refusing a cold fallback" in result.stderr


def test_snapshot_bootstrap_captures_exact_prefix_without_sending_chat(tmp_path: Path) -> None:
    extension_url = EXTENSION.as_uri()
    output = tmp_path / "bootstrap.json"
    harness = f"""
const calls = [];
globalThis.fetch = async (url, options) => {{
  const body = JSON.parse(options.body);
  calls.push({{ url, body, headers: options.headers }});
  if (url.endsWith("/tokenize")) {{
    return {{ ok: true, status: 200, async text() {{
      return JSON.stringify({{ tokens: Array.from({{ length: 60310 }}, (_, index) => index) }});
    }} }};
  }}
  if (url.endsWith("/v1/completions")) {{
    return {{ ok: true, status: 200, async text() {{
      return JSON.stringify({{ usage: {{ prompt_tokens: 60298 }} }});
    }} }};
  }}
  throw new Error("unexpected URL");
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const payload = {{
  messages: [{{ role: "user", content: "private chat stays in memory" }}],
  model: "qwen3.8-27b-frozenlock",
  stream: true,
  tools: [{{ type: "function", function: {{ name: "read" }} }}],
}};
let aborts = 0;
let shutdowns = 0;
const ctx = {{
  abort() {{ aborts += 1; }},
  shutdown() {{ shutdowns += 1; }},
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
}};
const stopped = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (calls.length !== 2 || aborts !== 1 || shutdowns !== 1) process.exit(30);
if (!calls[0].url.endsWith("/tokenize") || calls[0].body.tools.length !== 1) process.exit(31);
const capture = calls[1].body;
if (!calls[1].url.endsWith("/v1/completions") || capture.prompt.length !== 60298) process.exit(32);
if (capture.prompt[0] !== 0 || capture.prompt[60297] !== 60297) process.exit(33);
const contract = capture.kv_transfer_params.qwen_250k_cache;
if (contract.mode !== "capture" || contract.manifest_sha256 !== null) process.exit(34);
if (payload.kv_transfer_params !== undefined) process.exit(35);
if (JSON.stringify(stopped).includes("private chat") ||
    stopped.messages?.[0]?.content !== ".") process.exit(36);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "capture",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_OUTPUT": str(output),
        }
    )
    environment.pop("QWEN_PI_FIXED_SLOT_MANIFEST_SHA256", None)
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr
    receipt = json.loads(output.read_text(encoding="utf-8"))
    assert receipt["schema"] == "urn:qwen-r9700:pi-fixed-slot-bootstrap:v1"
    assert receipt["prompt_tokens"] == 60_310
    assert receipt["snapshot_tokens"] == 60_298
    assert receipt["prefix_token_ids_sha256"] == _token_digest(range(60_298))
