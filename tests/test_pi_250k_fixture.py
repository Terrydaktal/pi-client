from __future__ import annotations

import hashlib
import json
import stat
import subprocess
from pathlib import Path

import pytest
from tokenizers import Tokenizer, models, pre_tokenizers

from qwen_r9700_lab import pi_250k_calibrate, pi_250k_fixture

ROOT = Path(__file__).resolve().parents[1]
GUARD = ROOT / "integrations" / "pi" / "qwen-250k-qualification.mjs"


def _word_tokenizer(path: Path) -> None:
    vocabulary = {
        "[UNK]": 0,
        "one": 1,
        "red": 2,
        "sun": 3,
        "two": 4,
        "map": 5,
        "oak": 6,
    }
    tokenizer = Tokenizer(models.WordLevel(vocabulary, unk_token="[UNK]"))
    tokenizer.pre_tokenizer = pre_tokenizers.Whitespace()
    tokenizer.save(str(path))
    (path.parent / "tokenizer_config.json").write_text("{}\n", encoding="utf-8")
    (path.parent / "chat_template.jinja").write_text("{{ messages }}\n", encoding="utf-8")


def _build(tmp_path: Path, name: str = "fixture") -> tuple[Path, dict[str, object]]:
    tokenizer_path = tmp_path / "tokenizer.json"
    if not tokenizer_path.exists():
        _word_tokenizer(tokenizer_path)
    output_dir = tmp_path / name
    pi_250k_fixture.build_fixture(
        tokenizer_json=tokenizer_path,
        output_dir=output_dir,
        cwd=ROOT,
        calibrated_chat_overhead_tokens=80,
        target_prompt_tokens=800,
        model_context_tokens=1_000,
        completion_cap_tokens=100,
        clone_count=3,
        max_first_data_seconds=30,
        min_output_tokens=64,
    )
    manifest = json.loads((output_dir / "manifest.json").read_text(encoding="utf-8"))
    return output_dir, manifest


def _write_production_guard_manifest(path: Path, manifest: dict[str, object]) -> dict[str, object]:
    production = json.loads(json.dumps(manifest))
    accounting = production["token_accounting"]
    accounting.update(
        {
            "target_prompt_tokens": 249_957,
            "predicted_prompt_tokens": 249_957,
            "completion_cap_tokens": 2_048,
            "model_context_tokens": 253_792,
            "reserved_context_tokens": 3_835,
        }
    )
    production["qualification"].update(
        {
            "target_output_rate_tps": 70,
            "interim_output_rate_tps": 70,
            "destination_output_rate_tps": 100,
            "configured_milestone": "interim",
            "rate_definition": (
                "(authoritative output tokens - output tokens reported with first data) / "
                "seconds after first data"
            ),
            "max_first_data_seconds": 30,
            "min_rate_window_seconds": 3,
            "min_output_tokens": 512,
        }
    )
    production.pop("manifest_payload_sha256", None)
    production["manifest_payload_sha256"] = hashlib.sha256(
        pi_250k_fixture._canonical_bytes(production)
    ).hexdigest()
    path.write_text(f"{json.dumps(production, indent=2, sort_keys=True)}\n", encoding="utf-8")
    return production


def test_builder_creates_exact_public_pristine_session_clones(tmp_path: Path) -> None:
    output_dir, manifest = _build(tmp_path)
    second_dir, second_manifest = _build(tmp_path, "fixture-again")

    accounting = manifest["token_accounting"]
    assert accounting["raw_filler_tokens"] == 720
    assert accounting["measured_raw_filler_tokens"] == 720
    assert accounting["predicted_prompt_tokens"] == 800
    assert accounting["reserved_context_tokens"] == 100
    assert manifest["public_data_only"] is True
    assert manifest["source_session"] is None
    assert manifest["safety"]["original_session_read"] is False
    assert manifest["safety"]["original_session_modified"] is False

    sessions = manifest["files"]["sessions"]
    repeated_sessions = second_manifest["files"]["sessions"]
    assert [item["purpose"] for item in sessions] == [
        "cold-prefix-prime",
        "warm-qualification",
        "warm-qualification",
    ]
    assert [item["sha256"] for item in sessions] == [item["sha256"] for item in repeated_sessions]

    contents = []
    for session in sessions:
        session_path = output_dir / session["path"]
        lines = session_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 2
        header, entry = map(json.loads, lines)
        assert header["type"] == "session"
        assert header["version"] == 3
        assert header["cwd"] == ROOT.as_posix()
        assert entry["type"] == "custom_message"
        assert entry["parentId"] is None
        assert entry["display"] is False
        assert entry["details"]["public_data_only"] is True
        contents.append(entry["content"])
        assert "PRIVATE_SENTINEL" not in entry["content"]
        assert stat.S_IMODE(session_path.stat().st_mode) == 0o600

    assert len(set(contents)) == 1
    counter = pi_250k_fixture.JsonTokenizerCounter(tmp_path / "tokenizer.json")
    assert counter.count(contents[0]) == 720
    assert stat.S_IMODE(output_dir.stat().st_mode) == 0o700
    assert stat.S_IMODE((output_dir / "manifest.json").stat().st_mode) == 0o600
    assert (second_dir / "session-01.jsonl").exists()


def test_builder_refuses_to_overwrite_any_existing_output_path(tmp_path: Path) -> None:
    tokenizer_path = tmp_path / "tokenizer.json"
    _word_tokenizer(tokenizer_path)
    output_dir = tmp_path / "already-there"
    output_dir.mkdir()
    marker = output_dir / "keep.txt"
    marker.write_text("keep", encoding="utf-8")

    with pytest.raises(pi_250k_fixture.Pi250kFixtureError, match="refusing to overwrite"):
        pi_250k_fixture.build_fixture(
            tokenizer_json=tokenizer_path,
            output_dir=output_dir,
            cwd=ROOT,
            calibrated_chat_overhead_tokens=80,
            target_prompt_tokens=800,
            model_context_tokens=1_000,
            completion_cap_tokens=100,
            min_output_tokens=64,
        )

    assert marker.read_text(encoding="utf-8") == "keep"


@pytest.mark.parametrize("returns_mapping", [False, True])
def test_offline_chat_template_calibration_is_content_hashed_and_exact(
    tmp_path: Path, returns_mapping: bool
) -> None:
    output_dir, _manifest = _build(tmp_path)

    class FakeChatTokenizer:
        def encode(self, _text: str, *, add_special_tokens: bool) -> list[int]:
            assert add_special_tokens is False
            return list(range(720))

        def apply_chat_template(
            self, messages: list[dict[str, str]], **kwargs: object
        ) -> list[int] | dict[str, list[int]]:
            assert [message["role"] for message in messages] == ["system", "user", "user"]
            assert kwargs == {
                "tokenize": True,
                "add_generation_prompt": True,
                "enable_thinking": True,
                "preserve_thinking": True,
                "reasoning_effort": "xhigh",
            }
            token_ids = list(range(800))
            return {"input_ids": token_ids} if returns_mapping else token_ids

    result = pi_250k_calibrate.calibrate_fixture(
        manifest_path=output_dir / "manifest.json",
        model_tokenizer_dir=tmp_path,
        tokenizer=FakeChatTokenizer(),
    )

    assert result["raw_filler_tokens"] == 720
    assert result["rendered_prompt_tokens"] == 800
    assert result["calibrated_chat_overhead_tokens"] == 80
    assert result["exact_target"] is True
    assert result["target_delta_tokens"] == 0
    assert result["inference_request_made"] is False
    assert set(result["message_content_sha256"]) == {"system", "filler", "benchmark"}
    assert set(result["tokenizer_metadata_sha256"]) == {
        "tokenizer.json",
        "tokenizer_config.json",
        "chat_template.jinja",
    }
    assert result["calibration_runtime_versions"] == {"tokenizer_provider": "injected-test-double"}


def test_documented_bash_system_prompt_substitution_matches_guard_hash(tmp_path: Path) -> None:
    output_dir, manifest = _build(tmp_path)
    system_path = output_dir / "system-prompt.txt"
    result = subprocess.run(
        ["bash", "-c", 'value=$(<"$1"); printf %s "$value"', "bash", str(system_path)],
        check=True,
        capture_output=True,
        text=True,
    )

    assert result.stdout == pi_250k_fixture.BASE_SYSTEM_PROMPT
    effective = pi_250k_fixture.effective_system_prompt(result.stdout, ROOT)
    assert (
        hashlib.sha256(effective.encode()).hexdigest()
        == manifest["request_contract"]["effective_system_prompt_sha256"]
    )


def test_guard_accepts_only_public_contract_and_emits_content_free_evidence(tmp_path: Path) -> None:
    output_dir, manifest = _build(tmp_path)
    session_lines = (output_dir / "session-01.jsonl").read_text(encoding="utf-8").splitlines()
    filler = json.loads(session_lines[1])["content"]
    base_system = (output_dir / "system-prompt.txt").read_text(encoding="utf-8")
    effective_system = pi_250k_fixture.effective_system_prompt(base_system, ROOT)
    benchmark = (output_dir / "benchmark-prompt.txt").read_text(encoding="utf-8")
    manifest_path = output_dir / "manifest.json"
    small_manifest_path = output_dir / "manifest-small.json"
    small_manifest_path.write_text(f"{json.dumps(manifest)}\n", encoding="utf-8")
    manifest = _write_production_guard_manifest(manifest_path, manifest)
    missing_manifest = output_dir / "does-not-exist.json"

    harness = """
let now = 0;
Object.defineProperty(globalThis, "performance", {
  value: { now() { return now; } },
  configurable: true,
});

process.env.QWEN_PI_250K_MANIFEST = __MANIFEST__;
const qualification = (await import(__GUARD__ + "?valid")).default;
const handlers = new Map();
qualification({ on(name, handler) { handlers.set(name, handler); } });
const statuses = [];
let currentSessionId = __WARM1__;
const ctx = {
  mode: "tui",
  model: { provider: "qwen-r9700", api: "openai-completions" },
  sessionManager: { getSessionId() { return currentSessionId; } },
  ui: { setStatus(key, value) { statuses.push([key, value]); } },
};

await handlers.get("agent_start")({}, ctx);
const compact = await handlers.get("session_before_compact")({}, ctx);
if (compact?.cancel !== true) process.exit(10);
if (statuses.length !== 0) process.exit(28);

now = 1_000;
const validPayload = {
  model: "qwen3.8-27b-frozenlock",
  messages: [
    { role: "system", content: __SYSTEM__ },
    { role: "user", content: [{ type: "text", text: __FILLER__ }] },
    { role: "user", content: __BENCHMARK__ },
  ],
  stream: true,
  stream_options: { include_usage: true, continuous_usage_stats: true, discarded: "x" },
  max_completion_tokens: 1,
  temperature: 0,
  top_p: 1,
  top_k: 1,
  chat_template_kwargs: {
    enable_thinking: true,
    preserve_thinking: true,
    reasoning_effort: "xhigh",
  },
  unrecognized_private_field: "must be stripped",
};
const accepted = await handlers.get("before_provider_request")({ payload: validPayload }, ctx);
if (accepted.max_completion_tokens !== 2048) process.exit(11);
if (accepted.stream_options.continuous_usage_stats !== true) process.exit(12);
if (accepted.unrecognized_private_field !== undefined) process.exit(13);
if (accepted.stream_options.discarded !== undefined) process.exit(14);

now = 2_000;
await handlers.get("message_update")({ assistantMessageEvent: {
  type: "thinking_delta", delta: "x", partial: { usage: { output: 8 } },
}}, ctx);
now = 8_000;
await handlers.get("message_update")({ assistantMessageEvent: {
  type: "done", message: { usage: { output: 608 } },
}}, ctx);
await handlers.get("message_end")({ message: {
  role: "assistant", stopReason: "stop",
  usage: { input: 100000, cacheRead: 149957, cacheWrite: 0, output: 608 },
}}, ctx);
const qualified = statuses.at(-1)[1];
if (!qualified.includes("Pi 250K WARM 1/2 INTERIM QUALIFIED")) process.exit(15);
if (!qualified.includes("249,957 prompt tok")) process.exit(16);
if (!qualified.includes("100.0 tok/s post-first")) process.exit(17);
if (qualified.includes(__FILLER__.slice(0, 40))) process.exit(18);
await handlers.get("session_before_compact")({}, ctx);
if (statuses.at(-1)[1] !== qualified) process.exit(29);

await handlers.get("agent_start")({}, ctx);
now = 10_000;
await handlers.get("before_provider_request")({ payload: validPayload }, ctx);
now = 40_000;
await handlers.get("message_update")({ assistantMessageEvent: {
  type: "thinking_delta", delta: "x", partial: { usage: { output: 8 } },
}}, ctx);
now = 46_000;
await handlers.get("message_update")({ assistantMessageEvent: {
  type: "done", message: { usage: { output: 608 } },
}}, ctx);
await handlers.get("message_end")({ message: {
  role: "assistant", stopReason: "length",
  usage: { input: 100000, cacheRead: 149957, cacheWrite: 0, output: 608 },
}}, ctx);
if (!statuses.at(-1)[1].includes("FAIL[firstData]")) process.exit(27);

await handlers.get("agent_start")({}, ctx);
now = 47_000;
await handlers.get("before_provider_request")({ payload: validPayload }, ctx);
now = 48_000;
await handlers.get("message_update")({ assistantMessageEvent: {
  type: "thinking_delta", delta: "x", partial: { usage: { output: 8 } },
}}, ctx);
now = 54_000;
await handlers.get("message_update")({ assistantMessageEvent: {
  type: "error", error: { usage: { output: 608 } },
}}, ctx);
await handlers.get("message_end")({ message: {
  role: "assistant", stopReason: "error",
  usage: { input: 100000, cacheRead: 149957, cacheWrite: 0, output: 608 },
}}, ctx);
if (!statuses.at(-1)[1].includes("FAIL[terminal]")) process.exit(30);

currentSessionId = __PRIME__;
await handlers.get("agent_start")({}, ctx);
now = 55_000;
await handlers.get("before_provider_request")({ payload: validPayload }, ctx);
now = 56_000;
await handlers.get("message_update")({ assistantMessageEvent: {
  type: "thinking_delta", delta: "x", partial: { usage: { output: 8 } },
}}, ctx);
now = 62_000;
await handlers.get("message_update")({ assistantMessageEvent: {
  type: "done", message: { usage: { output: 608 } },
}}, ctx);
await handlers.get("message_end")({ message: {
  role: "assistant", stopReason: "stop",
  usage: { input: 100000, cacheRead: 149957, cacheWrite: 0, output: 608 },
}}, ctx);
if (!statuses.at(-1)[1].includes("Pi 250K PRIME COMPLETE")) process.exit(32);
if (statuses.at(-1)[1].includes("QUALIFIED")) process.exit(33);

currentSessionId = __WARM1__;
await handlers.get("agent_start")({}, ctx);
now = 63_000;
const rejected = await handlers.get("before_provider_request")({ payload: {
  model: "qwen3.8-27b-frozenlock",
  messages: [
    { role: "system", content: __SYSTEM__ },
    { role: "user", content: __FILLER__ },
    { role: "user", content: "PRIVATE_SENTINEL" },
  ],
  stream: true,
  temperature: 0,
  top_p: 1,
  top_k: 1,
  chat_template_kwargs: {
    enable_thinking: true,
    preserve_thinking: true,
    reasoning_effort: "xhigh",
  },
}}, ctx);
if (JSON.stringify(rejected).includes("PRIVATE_SENTINEL")) process.exit(19);
if (rejected.max_completion_tokens !== 1 || rejected.messages.length !== 2) process.exit(20);
if (rejected.tools !== undefined) process.exit(21);
if (!statuses.at(-1)[1].includes("REJECTED")) process.exit(22);

process.env.QWEN_PI_250K_MANIFEST = __MISSING__;
const noManifest = (await import(__GUARD__ + "?missing")).default;
const missingHandlers = new Map();
noManifest({ on(name, handler) { missingHandlers.set(name, handler); } });
const missingResult = await missingHandlers.get("before_provider_request")({
  payload: { private: "PRIVATE_SENTINEL" },
}, ctx);
if (JSON.stringify(missingResult).includes("PRIVATE_SENTINEL")) process.exit(23);
if (missingResult.max_completion_tokens !== 1) process.exit(24);

process.env.QWEN_PI_250K_MANIFEST = __SMALL__;
const smallManifest = (await import(__GUARD__ + "?small")).default;
const smallHandlers = new Map();
smallManifest({ on(name, handler) { smallHandlers.set(name, handler); } });
const smallResult = await smallHandlers.get("before_provider_request")({
  payload: validPayload,
}, ctx);
if (smallResult.max_completion_tokens !== 1) process.exit(31);

const throwingCtx = {
  ...ctx,
  ui: { setStatus() { throw new Error("UI unavailable"); } },
};
await handlers.get("agent_start")({}, throwingCtx);
const uiFailureResult = await handlers.get("before_provider_request")({
  payload: { private: "PRIVATE_SENTINEL" },
}, throwingCtx);
if (JSON.stringify(uiFailureResult).includes("PRIVATE_SENTINEL")) process.exit(25);
if (uiFailureResult.max_completion_tokens !== 1) process.exit(26);
"""
    replacements = {
        "__MANIFEST__": json.dumps(manifest_path.as_posix()),
        "__MISSING__": json.dumps(missing_manifest.as_posix()),
        "__SMALL__": json.dumps(small_manifest_path.as_posix()),
        "__GUARD__": json.dumps(GUARD.as_uri()),
        "__SYSTEM__": json.dumps(effective_system),
        "__FILLER__": json.dumps(filler),
        "__BENCHMARK__": json.dumps(benchmark),
        "__PRIME__": json.dumps(manifest["files"]["sessions"][0]["session_id"]),
        "__WARM1__": json.dumps(manifest["files"]["sessions"][1]["session_id"]),
    }
    for placeholder, value in replacements.items():
        harness = harness.replace(placeholder, value)

    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr
    assert manifest["qualification"]["target_output_rate_tps"] == 70.0
    assert manifest["qualification"]["interim_output_rate_tps"] == 70.0
    assert manifest["qualification"]["destination_output_rate_tps"] == 100.0
    assert manifest["qualification"]["configured_milestone"] == "interim"
    assert manifest["qualification"]["max_first_data_seconds"] == 30
    assert manifest["qualification"]["required_passes"] == 2
    assert pi_250k_fixture.MAX_FIRST_DATA_SECONDS == 5.0
