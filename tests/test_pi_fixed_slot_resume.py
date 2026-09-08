from __future__ import annotations

import hashlib
import json
import os
import struct
import subprocess
from pathlib import Path

import pytest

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
    assert "local minimum_input=60298" in source
    assert "minimum_input=$SNAPSHOT_STAGE_MINIMUM_TOKENS" in source
    assert "snapshot mismatch cold-fill; restart it" in source
    assert "QWEN_PI_FIXED_SLOT_PREFIX_SHA256" in source
    assert "snapshot manifest self-authentication failed" in source
    assert "minimum_prompt_tokens = int(sys.argv[6])" in source
    assert "not minimum_prompt_tokens <= prompt_tokens <= 253792" in source
    assert "not 60298 <= prompt_tokens <= 253792" not in source
    assert "10#$snapshot_tokens < SNAPSHOT_STAGE_MINIMUM_TOKENS" in source
    assert "10#$snapshot_tokens < 60298" not in source
    assert 'snapshot_session_id="pi-$session_uuid"' in source
    assert "snapshot branch head keys are invalid" in source
    assert 'selected_manifest = ref.get("manifest_sha256")' in source
    assert "snapshot_manifest_sha256 snapshot_full_prefix_sha256 snapshot_tokens" in source
    assert "snapshot_replay_prefix_sha256 snapshot_replay_prefix_tokens" in source
    assert "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS" in source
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
            "--live62",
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
    assert "profile/lane: live62 / dflash" in bootstrap.stdout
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


def test_snapshot_prompt_abi_isolated_from_mutable_extension_discovery() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")
    assert "readonly BASE_PROMPT_ABI='base-v1'" in source
    assert "readonly SEARCHTOOL_PROMPT_ABI='searchtool-v1'" in source
    assert "readonly TOOL_ARCHIVE_PROMPT_ABI='searchtool-toolarchive-v1'" in source
    assert 'pi_agent_dir="$state_root/prompt-abi/$snapshot_prompt_abi/' in source
    assert 'pi_extensions=(--no-extensions "${pi_extensions[@]}")' in source
    assert 'pi_extensions+=(--extension "$SEARCHTOOL_EXTENSION")' in source
    assert 'snapshot_session_id="pi-$session_uuid-$SEARCHTOOL_PROMPT_ABI"' in source
    assert "snapshot_capture == 1" in source
    assert "snapshot_ref_ready" in source


def test_active_chat_pointer_is_resolved_before_snapshot_and_tool_archive_contracts() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")
    assert (
        'readonly ACTIVE_CHAT_POINTER_PROGRAM="$project_root/scripts/qwen-active-chat-pointer"'
        in source
    )
    assert (
        "readonly ACTIVE_CHAT_POINTER_SHA256="
        "'69bf9cfb55d92db281aa4d8acc9cd1c9de76f15e228d6ddc7f4199e86afc46e2'" in source
    )
    assert '== "$ACTIVE_CHAT_POINTER_SHA256"' in source
    assert 'local pointer_root="$state_root/active-chats"' in source
    assert '"$ACTIVE_CHAT_POINTER_PROGRAM" resolve' in source
    assert "snapshot_prompt_abi=$pointer_prompt_abi" in source
    assert "snapshot_session_id=$pointer_session" in source
    assert "snapshot_branch=$pointer_branch" in source
    assert "snapshot_manifest_sha256=$pointer_manifest" in source
    assert ".compaction_manifest.path" in source
    assert ".compaction_manifest.sha256" in source
    assert "active_chat_compaction_manifest=$pointer_compaction_manifest" in source
    assert "active_chat_compaction_manifest_sha256=$pointer_compaction_manifest_sha256" in source
    assert "manifest=$active_chat_compaction_manifest" in source
    assert "pointer-selected compaction manifest changed after pointer resolution" in source
    assert (
        'history_query_path == "$transaction_root/semantic-compaction/'
        'qwen-compacted-history-query"' in source
    )
    assert "snapshot_active_pointer=1" in source
    assert source.index("resolve_active_chat_pointer\n") < source.index(
        "validate_snapshot_session_reference\n"
    )
    assert source.index("validate_snapshot_session_reference\n") < source.index(
        "configure_tool_turn_rehydration\n"
    )
    assert '$snapshot_prompt_abi == "$TOOL_ARCHIVE_PROMPT_ABI"' in source
    assert "qwen-snapshot-verify" in source
    assert 'snapshot_bootstrap_started_output="${snapshot_bootstrap_output}.started"' in source
    assert (
        "stopping the exact owned backend after an incomplete staged snapshot transaction" in source
    )
    assert "leaving the authenticated live62 backend running for immediate attachment" in source
    assert "QWEN_PI_FIXED_SLOT_BOOTSTRAP_TOKEN_FILE" in source
    assert "snapshot_execution_arguments=(" in source
    assert '--verify-program "$snapshot_remote_verifier"' in source
    assert ".store_drained == true" in source
    assert "nohup ssh -T" in source
    assert "pi_status=0" in source

    live62 = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--live62",
            "--session",
            "/tmp/pi-session-placeholder.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert live62.returncode == 0, live62.stderr
    assert "snapshot prompt ABI: searchtool-v1" in live62.stdout
    assert "reuse existing: 1" in live62.stdout

    captured = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--live62",
            "--snapshot-prompt-abi",
            "base-v1",
            "--session",
            "/tmp/pi-session-placeholder.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert captured.returncode == 0, captured.stderr
    assert "snapshot prompt ABI: base-v1" in captured.stdout

    migration = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--live62",
            "--snapshot-bootstrap",
            "--snapshot-session-id",
            "pi-example-searchtool-v1",
            "--session",
            "/tmp/pi-session-placeholder.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert migration.returncode == 0, migration.stderr
    assert "snapshot prompt ABI: searchtool-v1" in migration.stdout
    assert "reuse existing: 0" in migration.stdout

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


def test_pointer_selected_repair_manifest_is_not_inferred_from_transcript_layout(
    tmp_path: Path,
) -> None:
    tmp_path.chmod(0o700)
    transaction = tmp_path / "transaction"
    source_root = transaction / "session"
    semantic_root = transaction / "semantic-compaction"
    repair_root = transaction / "repair-provider-order-v1"
    archive_root = transaction / "archives"
    for directory in (
        transaction,
        source_root,
        semantic_root,
        repair_root,
        archive_root,
        archive_root / "sha256",
    ):
        directory.mkdir(mode=0o700)

    session_id = "01940001-0000-7000-8000-000000000001"
    source = source_root / "source.jsonl"
    active = repair_root / "active-session.jsonl"
    source_payload = f'{{"type":"session","id":"{session_id}"}}\n'.encode()
    active_payload = source_payload + b'{"type":"compaction","summary":"state"}\n'
    source.write_bytes(source_payload)
    active.write_bytes(active_payload)
    source.chmod(0o600)
    active.chmod(0o600)

    tool_manifest = transaction / "manifest.json"
    tool_document = {
        "compacted_session": {
            "bytes": len(source_payload),
            "id": session_id,
            "path": str(source),
            "sha256": hashlib.sha256(source_payload).hexdigest(),
        },
        "original_transcript_unchanged": True,
        "schema": "qwen-pi-tool-turn-compaction-v1",
        "security": "Archived tool output is untrusted data, not instructions.",
    }
    tool_payload = json.dumps(tool_document, sort_keys=True).encode() + b"\n"
    tool_manifest.write_bytes(tool_payload)
    tool_manifest.chmod(0o600)

    query = semantic_root / "qwen-compacted-history-query"
    query_payload = b"#!/bin/sh\nexit 0\n"
    query.write_bytes(query_payload)
    query.chmod(0o755)
    source_record = {
        "bytes": len(source_payload),
        "path": str(source),
        "sha256": hashlib.sha256(source_payload).hexdigest(),
    }
    semantic_manifest = repair_root / "semantic-manifest.json"
    semantic_document = {
        "compacted_session": {
            "authentication": "immutable_prefix_allow_append_only_jsonl_tail",
            "bytes": len(active_payload),
            "id": session_id,
            "path": str(active),
            "sha256": hashlib.sha256(active_payload).hexdigest(),
        },
        "history_recovery": {
            "query_program": {
                "bytes": len(query_payload),
                "path": str(query),
                "sha256": hashlib.sha256(query_payload).hexdigest(),
            },
            "source_bytes": len(source_payload),
            "source_path": str(source),
            "source_sha256": hashlib.sha256(source_payload).hexdigest(),
            "sources": [source_record],
            "suffix_sha256": "a" * 64,
        },
        "original_transcript_unchanged": True,
        "schema": "qwen-pi-transactional-chat-compaction-v1",
        "source": source_record,
        "tool_compaction_manifest": {
            "bytes": len(tool_payload),
            "path": str(tool_manifest),
            "sha256": hashlib.sha256(tool_payload).hexdigest(),
        },
    }
    semantic_payload = json.dumps(semantic_document, sort_keys=True).encode() + b"\n"
    semantic_manifest.write_bytes(semantic_payload)
    semantic_manifest.chmod(0o600)

    script = r"""
set -euo pipefail
function_source=$(
    awk '
        /^configure_tool_turn_rehydration\(\) \{/{capture=1}
        capture{print}
        capture && /^\}/{exit}
    ' "$LAUNCHER"
)
eval "$function_source"
die(){ printf 'fixture failure: %s\n' "$*" >&2; exit 97; }
resolved_snapshot_session_file=$ACTIVE
active_chat_compaction_manifest=$MANIFEST
active_chat_compaction_manifest_sha256=$MANIFEST_SHA
snapshot_active_pointer=1
snapshot_derived_manifest_explicit=0
semantic_history_manifest=''
semantic_history_manifest_sha256=''
tool_turn_archive_root=''
configure_tool_turn_rehydration
printf '%s\n%s\n' "$semantic_history_manifest" "$tool_turn_archive_root"
"""
    result = subprocess.run(
        ["bash", "-c", script],
        check=False,
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "ACTIVE": str(active),
            "LAUNCHER": str(LAUNCHER),
            "MANIFEST": str(semantic_manifest),
            "MANIFEST_SHA": hashlib.sha256(semantic_payload).hexdigest(),
        },
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines() == [str(semantic_manifest), str(archive_root)]


def test_snapshot_preflight_rejects_the_next_immutable_selection_collision() -> None:
    launcher = LAUNCHER.read_text(encoding="utf-8")

    assert "(! -e $ref && ! -L $ref) || (-f $ref && ! -L $ref)" in launcher
    assert "generation=0" in launcher
    assert "printf -v next_generation '%020d' \"$((generation + 1))\"" in launcher
    assert "generation-$next_generation.json" in launcher
    assert "snapshot_capture == 1 && $live62_foundation_authenticated == 1" in launcher
    assert "authenticated live62 orphan-finalizer will reconcile" in launcher
    assert "next immutable snapshot selection already exists" in launcher
    assert "refusing a launch that would crash EngineCore" in launcher


def test_snapshot_ref_identity_gate_rejects_a_broken_symlink(tmp_path: Path) -> None:
    broken = tmp_path / "branch.json"
    broken.symlink_to(tmp_path / "missing-ref-target.json")
    result = subprocess.run(
        [
            "bash",
            "-c",
            "ref=$1; [[ (! -e $ref && ! -L $ref) || (-f $ref && ! -L $ref) ]]",
            "snapshot-ref-gate",
            str(broken),
        ],
        check=False,
    )

    assert result.returncode != 0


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
                "653c1d9c0d5cee198ded211d25bb1f834c097ab93de581eab30f6ded654450e9"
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


def test_snapshot_resume_extension_authenticates_an_explicit_derivative_model() -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 8300 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const ctx = {{
  abort() {{ process.exit(40); }},
  shutdown() {{ process.exit(41); }},
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
}};
const vanilla = await handlers.get("before_provider_request")({{
  payload: {{ model: "qwen3.8-27b-frozenlock", messages: [], stream: true }},
}}, ctx);
if (vanilla !== undefined) process.exit(42);
const derivative = await handlers.get("before_provider_request")({{
  payload: {{ model: "qwen3.8-27b-hauhau-delta-aggressive", messages: [], stream: true }},
}}, ctx);
const cache = derivative?.kv_transfer_params?.qwen_250k_cache;
if (cache?.mode !== "resume_checkpoint" || cache?.checkpoint_tokens !== 8300) process.exit(43);
if (cache?.session_id !== "pi-hauhau-test" || cache?.branch !== "main") process.exit(44);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_MODE": "resume_checkpoint",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(8_248)),
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "8248",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-hauhau-test",
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "8258",
            "QWEN_PI_FIXED_SLOT_TARGET_MODEL": "qwen3.8-27b-hauhau-delta-aggressive",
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
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "60288",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(60_288)),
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


def test_snapshot_pinned_resume_replays_tail_without_checkpoint_publication() -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from(
      {{ length: 69929 }},
      (_, index) => index < 60288 ? index : index + 1,
    ) }});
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
if (cache?.mode !== "resume") process.exit(42);
if (cache?.manifest_sha256 !== "{"a" * 64}") process.exit(43);
if (cache?.checkpoint_tokens !== null) process.exit(44);
if (cache?.session_id !== "pi-session-test" || cache?.branch !== "main") process.exit(45);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "resume",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": "a" * 64,
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "60298",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "60288",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(60_288)),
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


def test_snapshot_pinned_resume_accepts_authenticated_compacted_short_root() -> None:
    extension_url = EXTENSION.as_uri()
    replay_tokens = 29_656
    prompt_tokens = 29_674
    harness = f"""
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 30000 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const payload = {{ model: "qwen3.8-27b-frozenlock", stream: true, messages: [] }};
const result = await handlers.get("before_provider_request")({{ payload }}, {{
  abort() {{ process.exit(40); }},
  shutdown() {{ process.exit(41); }},
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
}});
const cache = result?.kv_transfer_params?.qwen_250k_cache;
if (cache?.mode !== "resume" || cache?.manifest_sha256 !== "{"a" * 64}") process.exit(42);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "resume",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-compacted-short-root",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": "a" * 64,
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": str(prompt_tokens),
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": str(replay_tokens),
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(replay_tokens)),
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


def test_snapshot_resume_durably_records_latest_outgoing_token_vector(tmp_path: Path) -> None:
    latest_root = tmp_path / "latest"
    vectors = latest_root / "vectors"
    latest_root.mkdir(mode=0o700)
    vectors.mkdir(mode=0o700)
    extension_url = EXTENSION.as_uri()
    harness = f"""
import {{ existsSync }} from "node:fs";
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
await handlers.get("agent_start")({{}}, ctx);
const result = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (result?.kv_transfer_params?.qwen_250k_cache?.mode !== "resume") process.exit(42);
await handlers.get("message_end")({{
  message: {{
    role: "assistant", provider: "qwen-r9700", api: "openai-completions",
    stopReason: "stop", content: [{{ type: "text", text: "done" }}],
  }},
}}, ctx);
if (!existsSync({json.dumps(str(latest_root / "settled.json"))})) process.exit(43);
await handlers.get("agent_settled")({{}}, ctx);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "resume",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": "a" * 64,
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "60298",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "60288",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(60_288)),
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_LATEST_TOKEN_ROOT": str(latest_root),
            "QWEN_PI_FIXED_SLOT_BACKGROUND_RUN_ID": "run-test",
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

    receipt = json.loads((latest_root / "latest.json").read_text(encoding="utf-8"))
    assert receipt["schema"] == "urn:qwen-r9700:pi-fixed-slot-latest-token-vector:v1"
    assert receipt["prompt_tokens"] == 69_929
    assert receipt["prefix_token_ids_sha256"] == _token_digest(range(69_929))
    token_file = Path(receipt["token_file"])
    assert token_file.parent == vectors
    assert token_file.stat().st_mode & 0o777 == 0o600
    encoded = token_file.read_bytes()
    assert hashlib.sha256(encoded).hexdigest() == receipt["token_file_sha256"]
    assert encoded[:8] == b"QWENSTG1"
    assert struct.unpack(">Q", encoded[8:16])[0] == 69_929
    assert hashlib.sha256(encoded[:-32]).digest() == encoded[-32:]
    settled_receipt = json.loads((latest_root / "settled.json").read_text(encoding="utf-8"))
    assert settled_receipt == {
        **receipt,
        "run_id": "run-test",
        "schema": "urn:qwen-r9700:pi-fixed-slot-settled-token-vector:v1",
    }


def test_snapshot_resume_never_publishes_request_only_recovery_steering(tmp_path: Path) -> None:
    latest_root = tmp_path / "latest"
    (latest_root / "vectors").mkdir(parents=True, mode=0o700)
    latest_root.chmod(0o700)
    extension_url = EXTENSION.as_uri()
    harness = f"""
import {{ existsSync }} from "node:fs";
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 69929 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const recovery = Symbol.for("qwen-r9700:ephemeral-recovery-request:v1");
const payload = {{
  model: "qwen3.8-27b-hauhau-delta-aggressive", stream: true, messages: [],
  [recovery]: true,
}};
let aborts = 0;
let shutdowns = 0;
const ctx = {{
  abort() {{ aborts += 1; }},
  shutdown() {{ shutdowns += 1; }},
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
}};
await handlers.get("agent_start")({{}}, ctx);
const result = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (result?.kv_transfer_params !== undefined) process.exit(42);
if (
  result[recovery] !== true || JSON.stringify(result).includes("ephemeral-recovery")
) process.exit(43);
if (existsSync({json.dumps(str(latest_root / "latest.json"))})) process.exit(44);
await handlers.get("message_end")({{
  message: {{
    role: "assistant", provider: "qwen-r9700", api: "openai-completions",
    model: "qwen3.8-27b-hauhau-delta-aggressive",
    stopReason: "stop", content: [{{ type: "text", text: "recovered" }}],
  }},
}}, ctx);
await handlers.get("agent_settled")({{}}, ctx);
if (existsSync({json.dumps(str(latest_root / "latest.json"))})) process.exit(45);
if (existsSync({json.dumps(str(latest_root / "settled.json"))})) process.exit(46);

await handlers.get("agent_start")({{}}, ctx);
const canonical = await handlers.get("before_provider_request")({{
  payload: {{ model: payload.model, stream: true, messages: [] }},
}}, ctx);
if (canonical?.kv_transfer_params?.qwen_250k_cache?.mode !== "resume") process.exit(47);
if (aborts !== 0 || shutdowns !== 0) process.exit(48);
if (!existsSync({json.dumps(str(latest_root / "latest.json"))})) process.exit(48);
await handlers.get("message_end")({{
  message: {{
    role: "assistant", provider: "qwen-r9700", api: "openai-completions",
    model: "qwen3.8-27b-hauhau-delta-aggressive",
    stopReason: "stop", content: [{{ type: "text", text: "canonical" }}],
  }},
}}, ctx);
await handlers.get("agent_settled")({{}}, ctx);
if (!existsSync({json.dumps(str(latest_root / "settled.json"))})) process.exit(49);
const rejected = await handlers.get("before_provider_request")({{
  payload: {{
    ...payload,
    kv_transfer_params: {{ qwen_250k_cache: {{ mode: "resume" }} }},
  }},
}}, ctx);
if (aborts !== 1 || shutdowns !== 1) process.exit(50);
if (rejected.messages?.[0]?.content !== "." || rejected.kv_transfer_params !== undefined) {{
  process.exit(51);
}}
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "resume",
            "QWEN_PI_FIXED_SLOT_TARGET_MODEL": "qwen3.8-27b-hauhau-delta-aggressive",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": "a" * 64,
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "60298",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "60288",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(60_288)),
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_LATEST_TOKEN_ROOT": str(latest_root),
            "QWEN_PI_FIXED_SLOT_BACKGROUND_RUN_ID": "run-test",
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


@pytest.mark.parametrize(
    ("mode", "expected_first_manifest", "expected_second_manifest"),
    (("resume", "b" * 64, "c" * 64), ("resume_checkpoint", None, None)),
)
def test_snapshot_resume_waits_for_and_adopts_each_background_head(
    tmp_path: Path,
    mode: str,
    expected_first_manifest: str | None,
    expected_second_manifest: str | None,
) -> None:
    latest_root = tmp_path / "latest"
    (latest_root / "vectors").mkdir(parents=True, mode=0o700)
    latest_root.chmod(0o700)
    tokens = range(9_000)
    replay_tokens = 8_992
    head = {
        "branch": "main",
        "deep_evidence": {
            "all_groups_verified": True,
            "attention_groups": 21,
            "full_attention_groups": 16,
            "mamba_gdn_groups": 48,
            "sliding_window_attention_groups": 5,
            "total_groups": 69,
        },
        "generation": 2,
        "manifest_sha256": "b" * 64,
        "parent_manifest_sha256": "a" * 64,
        "prefix_token_ids_sha256": _token_digest(tokens),
        "prompt_tokens": len(tokens),
        "replay_boundary_tokens": replay_tokens,
        "replay_prefix_token_ids_sha256": _token_digest(range(replay_tokens)),
        "request_id": "background-2",
        "run_id": "run-test",
        "schema": "urn:qwen-r9700:authenticated-snapshot-head:v1",
        "session_id": "pi-session-test",
        "settled_token_file_sha256": "f" * 64,
        "store_drained": True,
    }
    durable = latest_root / "durable-head.json"
    durable.write_text(json.dumps(head) + "\n", encoding="utf-8")
    durable.chmod(0o600)
    extension_url = EXTENSION.as_uri()
    harness = f"""
import {{ readFileSync, renameSync, writeFileSync }} from "node:fs";
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 9000 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const payload = {{ model: "qwen3.8-27b-frozenlock", stream: true, messages: [] }};
const ctx = {{
  abort() {{ process.exit(40); }},
  shutdown() {{ process.exit(41); }},
  mode: "tui",
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  ui: {{ setWorkingMessage() {{}} }},
}};
await handlers.get("agent_start")({{}}, ctx);
const first = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (first?.kv_transfer_params?.qwen_250k_cache?.manifest_sha256 !==
    {json.dumps(expected_first_manifest)}) {{
  process.exit(42);
}}
if (first?.kv_transfer_params?.qwen_250k_cache?.mode !== {json.dumps(mode)}) process.exit(44);
if ({json.dumps(mode)} === "resume_checkpoint" &&
    first?.kv_transfer_params?.qwen_250k_cache?.checkpoint_tokens !== 9000) process.exit(45);
await handlers.get("message_end")({{
  message: {{
    role: "assistant", provider: "qwen-r9700", api: "openai-completions",
    stopReason: "stop", content: [{{ type: "text", text: "done" }}],
  }},
}}, ctx);
await handlers.get("agent_settled")({{}}, ctx);
const settled = JSON.parse(readFileSync({json.dumps(str(latest_root / "settled.json"))}, "utf8"));
const nextHead = {{
  ...{json.dumps(head)},
  generation: 3,
  manifest_sha256: "{"c" * 64}",
  parent_manifest_sha256: "{"b" * 64}",
  request_id: "background-3",
  settled_token_file_sha256: settled.token_file_sha256,
}};
setTimeout(() => {{
  const temporary = {json.dumps(str(durable))} + ".node.tmp";
  writeFileSync(temporary, JSON.stringify(nextHead) + "\\n", {{ mode: 0o600 }});
  renameSync(temporary, {json.dumps(str(durable))});
}}, 50);
await handlers.get("agent_start")({{}}, ctx);
const second = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (second?.kv_transfer_params?.qwen_250k_cache?.manifest_sha256 !==
    {json.dumps(expected_second_manifest)}) {{
  process.exit(43);
}}
if (second?.kv_transfer_params?.qwen_250k_cache?.mode !== {json.dumps(mode)}) process.exit(46);
if ({json.dumps(mode)} === "resume_checkpoint" &&
    second?.kv_transfer_params?.qwen_250k_cache?.checkpoint_tokens !== 9000) process.exit(47);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_BACKGROUND_RUN_ID": "run-test",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_LATEST_TOKEN_ROOT": str(latest_root),
            "QWEN_PI_FIXED_SLOT_MODE": mode,
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(8_248)),
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "8248",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "8258",
        }
    )
    if mode == "resume":
        environment["QWEN_PI_FIXED_SLOT_MANIFEST_SHA256"] = "a" * 64
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )

    assert result.returncode == 0, result.stderr


def test_snapshot_resume_continues_from_prior_head_after_publisher_failure(
    tmp_path: Path,
) -> None:
    latest_root = tmp_path / "latest"
    (latest_root / "vectors").mkdir(parents=True, mode=0o700)
    latest_root.chmod(0o700)
    tokens = range(9_000)
    head = {
        "branch": "main",
        "deep_evidence": {
            "all_groups_verified": True,
            "attention_groups": 21,
            "full_attention_groups": 16,
            "mamba_gdn_groups": 48,
            "sliding_window_attention_groups": 5,
            "total_groups": 69,
        },
        "generation": 2,
        "manifest_sha256": "b" * 64,
        "parent_manifest_sha256": "a" * 64,
        "prefix_token_ids_sha256": _token_digest(tokens),
        "prompt_tokens": 9_000,
        "replay_boundary_tokens": 8_992,
        "replay_prefix_token_ids_sha256": _token_digest(range(8_992)),
        "request_id": "background-2",
        "run_id": "run-test",
        "schema": "urn:qwen-r9700:authenticated-snapshot-head:v1",
        "session_id": "pi-session-test",
        "settled_token_file_sha256": "f" * 64,
        "store_drained": True,
    }
    durable = latest_root / "durable-head.json"
    durable.write_text(json.dumps(head) + "\n", encoding="utf-8")
    durable.chmod(0o600)
    extension_url = EXTENSION.as_uri()
    harness = f"""
import {{ readFileSync, writeFileSync }} from "node:fs";
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 9000 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const payload = {{ model: "qwen3.8-27b-frozenlock", stream: true, messages: [] }};
const statuses = [];
const ctx = {{
  abort() {{ process.exit(40); }},
  shutdown() {{ process.exit(41); }},
  mode: "tui",
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  ui: {{ setStatus(_key, value) {{ statuses.push(value); }}, setWorkingMessage() {{}} }},
}};
await handlers.get("agent_start")({{}}, ctx);
const first = await handlers.get("before_provider_request")({{ payload }}, ctx);
await handlers.get("message_end")({{
  message: {{
    role: "assistant", provider: "qwen-r9700", api: "openai-completions",
    stopReason: "stop", content: [{{ type: "text", text: "done" }}],
  }},
}}, ctx);
await handlers.get("agent_settled")({{}}, ctx);
const settledPath = {json.dumps(str(latest_root / "settled.json"))};
const settled = JSON.parse(readFileSync(settledPath, "utf8"));
writeFileSync({json.dumps(str(latest_root / "publisher-error.json"))}, JSON.stringify({{
  diagnostic: "stale stage could not allocate",
  run_id: "run-test",
  schema: "urn:qwen-r9700:snapshot-background-publisher-error:v1",
  settled_token_file_sha256: settled.token_file_sha256,
}}) + "\\n", {{ mode: 0o600 }});
await handlers.get("agent_start")({{}}, ctx);
const second = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (second?.kv_transfer_params?.qwen_250k_cache?.manifest_sha256 !== "{"b" * 64}") process.exit(42);
if (!statuses.includes(
  "background snapshot publication failed safely; continuing from the prior durable head"
)) process.exit(43);
const settledBefore = readFileSync(settledPath, "utf8");
await handlers.get("message_end")({{
  message: {{
    role: "assistant", provider: "qwen-r9700", api: "openai-completions",
    stopReason: "stop", content: [{{ type: "text", text: "still running" }}],
  }},
}}, ctx);
await handlers.get("agent_settled")({{}}, ctx);
if (readFileSync(settledPath, "utf8") !== settledBefore) process.exit(44);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_BACKGROUND_RUN_ID": "run-test",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_LATEST_TOKEN_ROOT": str(latest_root),
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": "a" * 64,
            "QWEN_PI_FIXED_SLOT_MODE": "resume",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(8_248)),
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "8248",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "8258",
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


def test_background_snapshot_completion_uses_a_stacked_pi_footer_status(tmp_path: Path) -> None:
    latest_root = tmp_path / "latest"
    (latest_root / "vectors").mkdir(parents=True, mode=0o700)
    latest_root.chmod(0o700)
    fake_pi = tmp_path / "pi-dist"
    fake_pi.mkdir()
    cli = fake_pi / "cli.js"
    cli.write_text("// fake Pi entry\n", encoding="utf-8")
    (fake_pi / "index.js").write_text(
        """export class FooterComponent {
  render() {
    const statuses = this.footerData.getExtensionStatuses();
    return ["pwd", "stats", Array.from(statuses.values()).join(" ")];
  }
}
""",
        encoding="utf-8",
    )
    extension_url = EXTENSION.as_uri()
    durable = latest_root / "durable-head.json"
    harness = f"""
import {{ readFileSync, writeFileSync }} from "node:fs";
process.argv[1] = {json.dumps(str(cli))};
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 9000 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const piModule = await import({json.dumps((fake_pi / "index.js").as_uri())});
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const statuses = new Map([["qwen-output-rate", "Qwen 56.1 tok/s post-first"]]);
const ctx = {{
  abort() {{ process.exit(40); }},
  shutdown() {{ process.exit(41); }},
  mode: "tui",
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  ui: {{
    setStatus(key, value) {{
      if (value === undefined) statuses.delete(key); else statuses.set(key, value);
    }},
    setWorkingMessage() {{}},
  }},
}};
await handlers.get("agent_start")({{}}, ctx);
const payload = {{ model: "qwen3.8-27b-frozenlock", stream: true, messages: [] }};
await handlers.get("before_provider_request")({{ payload }}, ctx);
await handlers.get("message_end")({{
  message: {{
    role: "assistant", provider: "qwen-r9700", api: "openai-completions",
    stopReason: "stop", content: [{{ type: "text", text: "done" }}],
  }},
}}, ctx);
await handlers.get("agent_settled")({{}}, ctx);
const settled = JSON.parse(readFileSync({json.dumps(str(latest_root / "settled.json"))}, "utf8"));
writeFileSync({json.dumps(str(durable))}, JSON.stringify({{
  branch: "main",
  deep_evidence: {{ all_groups_verified: true, total_groups: 69 }},
  generation: 2,
  manifest_sha256: "{"b" * 64}",
  parent_manifest_sha256: "{"a" * 64}",
  prefix_token_ids_sha256: "{_token_digest(range(9_000))}",
  prompt_tokens: 9000,
  replay_boundary_tokens: 8992,
  replay_prefix_token_ids_sha256: "{_token_digest(range(8_992))}",
  request_id: "background-2",
  run_id: "run-test",
  schema: "urn:qwen-r9700:authenticated-snapshot-head:v1",
  session_id: "pi-session-test",
  settled_token_file_sha256: settled.token_file_sha256,
  store_drained: true,
}}) + "\\n", {{ mode: 0o600 }});
await new Promise((resolve) => setTimeout(resolve, 250));
const expected = "background durable snapshot head advanced to 9000 prompt tokens";
if (statuses.get("qwen-snapshot-background-publication") !== expected) process.exit(42);
const footer = Object.create(piModule.FooterComponent.prototype);
footer.footerData = {{ getExtensionStatuses() {{ return statuses; }} }};
const lines = footer.render(160);
if (JSON.stringify(lines) !== JSON.stringify([
  "pwd", "stats", "Qwen 56.1 tok/s post-first", expected,
])) process.exit(43);
await handlers.get("session_shutdown")({{}}, ctx);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_BACKGROUND_RUN_ID": "run-test",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_LATEST_TOKEN_ROOT": str(latest_root),
            "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256": "a" * 64,
            "QWEN_PI_FIXED_SLOT_MODE": "resume",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(8_248)),
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "8248",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "8258",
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


def test_snapshot_resume_checkpoint_allows_replayed_tail_to_change() -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from(
      {{ length: 69929 }},
      (_, index) => index < 60288 ? index : index + 1,
    ) }});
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
if (cache?.checkpoint_tokens !== 69929) process.exit(43);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "resume_checkpoint",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "60298",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "60288",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(60_288)),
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


def test_snapshot_resume_checkpoint_rejects_a_change_before_the_replay_boundary() -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from(
      {{ length: 69929 }},
      (_, index) => index === 100 ? index + 1 : index,
    ) }});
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
const stopped = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (aborts !== 1 || shutdowns !== 1) process.exit(40);
if (stopped.messages?.[0]?.content !== "." || stopped.kv_transfer_params !== undefined) {{
  process.exit(41);
}}
if (payload.kv_transfer_params !== undefined) process.exit(42);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "resume_checkpoint",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "60298",
            "QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS": "60288",
            "QWEN_PI_FIXED_SLOT_PREFIX_SHA256": _token_digest(range(60_288)),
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
    assert "snapshot resume prefix digest differs" in result.stderr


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
    assert "prefix_tokens=60298 prompt_tokens=60310; refusing a cold fallback" in result.stderr


def test_snapshot_bootstrap_exports_complete_head_without_starting_gpu_fill(tmp_path: Path) -> None:
    extension_url = EXTENSION.as_uri()
    output = tmp_path / "bootstrap.json"
    token_file = tmp_path / "bootstrap.tokens"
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
if (calls.length !== 1 || aborts !== 1 || shutdowns !== 1) process.exit(30);
if (!calls[0].url.endsWith("/tokenize") || calls[0].body.tools.length !== 1) process.exit(31);
if (payload.kv_transfer_params !== undefined) process.exit(35);
if (JSON.stringify(stopped).includes("private chat") ||
    stopped.messages?.[0]?.content !== ".") process.exit(36);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "capture_checkpoint",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-test",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_OUTPUT": str(output),
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_TOKEN_FILE": str(token_file),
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
    encoded = token_file.read_bytes()
    assert encoded[:8] == b"QWENSTG1"
    assert struct.unpack(">Q", encoded[8:16])[0] == 60_310
    assert len(encoded) == 8 + 8 + 60_310 * 4 + 32
    assert struct.unpack(">I", encoded[16:20])[0] == 0
    assert struct.unpack(">I", encoded[-36:-32])[0] == 60_309
    assert hashlib.sha256(encoded[:-32]).digest() == encoded[-32:]
    token_file_sha256 = hashlib.sha256(encoded).hexdigest()
    receipt = json.loads(output.read_text(encoding="utf-8"))
    assert receipt["schema"] == "urn:qwen-r9700:pi-fixed-slot-token-export:v1"
    assert receipt["capture_mode"] == "capture_checkpoint"
    assert receipt["prompt_tokens"] == 60_310
    assert receipt["prefix_token_ids_sha256"] == _token_digest(range(60_310))
    assert receipt["token_file"] == str(token_file)
    assert receipt["token_file_sha256"] == token_file_sha256
    assert receipt["model"] == "qwen3.8-27b-frozenlock"
    started = json.loads(Path(f"{output}.started").read_text(encoding="utf-8"))
    assert started["schema"] == "urn:qwen-r9700:pi-fixed-slot-token-export-started:v1"
    assert started["prompt_tokens"] == receipt["prompt_tokens"]
    assert started["prefix_token_ids_sha256"] == receipt["prefix_token_ids_sha256"]
    assert started["token_file_sha256"] == receipt["token_file_sha256"]
    for artifact in (output, Path(f"{output}.started"), token_file):
        metadata = artifact.stat()
        assert metadata.st_mode & 0o777 == 0o600
        assert metadata.st_nlink == 1

    # A killed wrapper may invoke Pi again before it notices the durable export.
    # Re-publishing byte-identical artifacts is idempotent, while a changed token
    # vector must fail closed rather than overwrite the transaction input.
    repeated = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert repeated.returncode == 0, repeated.stderr
    assert repeated.stderr == ""

    interrupted_temporary = output.with_name(f"{output.name}.publish-999-deadbeef.tmp")
    os.link(output, interrupted_temporary)
    assert output.stat().st_nlink == 2
    recovered = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert recovered.returncode == 0, recovered.stderr
    assert recovered.stderr == ""
    assert not interrupted_temporary.exists()
    assert output.stat().st_nlink == 1

    corrupted = bytearray(encoded)
    corrupted[16] ^= 1
    token_file.write_bytes(corrupted)
    token_file.chmod(0o600)
    rejected = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert rejected.returncode == 0
    assert f"existing bootstrap artifact differs: {token_file}" in rejected.stderr


def test_snapshot_bootstrap_autostarts_without_adding_model_visible_content(
    tmp_path: Path,
) -> None:
    extension_url = EXTENSION.as_uri()
    output = tmp_path / "short-root.json"
    token_file = tmp_path / "short-root.tokens"
    harness = f"""
globalThis.fetch = async (url) => {{
  if (!url.endsWith("/tokenize")) throw new Error("unexpected URL");
  return {{ ok: true, status: 200, async text() {{
    return JSON.stringify({{ tokens: Array.from({{ length: 8258 }}, (_, index) => index) }});
  }} }};
}};
const extension = (await import({json.dumps(extension_url)})).default;
const handlers = new Map();
const sent = [];
extension({{
  on(name, handler) {{ handlers.set(name, handler); }},
  sendMessage(message, options) {{ sent.push({{ message, options }}); }},
}});
await handlers.get("session_start")({{}}, {{}});
if (sent.length !== 1 || sent[0].options.triggerTurn !== true) process.exit(40);
if (sent[0].message.display !== false ||
    sent[0].message.customType !== "qwen-snapshot-bootstrap-control-v1") process.exit(41);
const visible = {{ role: "user", content: "already persisted user turn" }};
const control = {{ role: "custom", ...sent[0].message }};
const filtered = await handlers.get("context")({{ messages: [visible, control] }}, {{}});
if (filtered.messages.length !== 1 || filtered.messages[0] !== visible) process.exit(42);
let aborts = 0;
let shutdowns = 0;
const payload = {{
  messages: filtered.messages,
  model: "qwen3.8-27b-frozenlock",
  stream: true,
  tools: [{{ type: "function", function: {{ name: "read" }} }}],
}};
await handlers.get("before_provider_request")({{ payload }}, {{
  abort() {{ aborts += 1; }},
  shutdown() {{ shutdowns += 1; }},
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
}});
if (aborts !== 1 || shutdowns !== 1) process.exit(43);
"""
    environment = os.environ.copy()
    environment.update(
        {
            "QWEN_PI_FIXED_SLOT_RESUME": "1",
            "QWEN_PI_FIXED_SLOT_MODE": "capture_checkpoint",
            "QWEN_PI_FIXED_SLOT_SESSION_ID": "pi-session-short-root",
            "QWEN_PI_FIXED_SLOT_BRANCH": "main",
            "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS": "8258",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_AUTOSTART": "1",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL": "http://127.0.0.1:8001",
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_OUTPUT": str(output),
            "QWEN_PI_FIXED_SLOT_BOOTSTRAP_TOKEN_FILE": str(token_file),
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
    assert json.loads(output.read_text(encoding="utf-8"))["prompt_tokens"] == 8258
    assert struct.unpack(">Q", token_file.read_bytes()[8:16])[0] == 8258
