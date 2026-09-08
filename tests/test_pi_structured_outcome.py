from __future__ import annotations

import hashlib
import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "integrations" / "pi" / "qwen-structured-outcome.mjs"
GUARD = ROOT / "integrations" / "pi" / "qwen-repetition-guard.mjs"
LAUNCHER = ROOT / "scripts" / "pi-remote-qwen"
PROBE = ROOT / "scripts" / "qwen-structured-outcome-probe"


def run_node(script: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["node", "--input-type=module", "--eval", script],
        check=False,
        capture_output=True,
        text=True,
    )


def test_structured_outcome_request_and_final_answer_contract() -> None:
    harness = f"""
import extension, {{
  FINAL_ANSWER_PARAMETERS,
  FINAL_ANSWER_TOOL_NAME,
}} from {json.dumps(EXTENSION.as_uri())};

const handlers = new Map();
let definition;
extension({{
  on(name, handler) {{ handlers.set(name, handler); }},
  registerTool(value) {{ definition = value; }},
}});

const expectedParameters = {{
  type: "object",
  additionalProperties: false,
  required: ["answer"],
  properties: {{ answer: {{ type: "string", minLength: 1 }} }},
}};
if (FINAL_ANSWER_TOOL_NAME !== "qwen_final_answer") process.exit(10);
if (definition?.name !== FINAL_ANSWER_TOOL_NAME) process.exit(11);
if (JSON.stringify(definition.parameters) !== JSON.stringify(expectedParameters)) process.exit(12);
if (JSON.stringify(FINAL_ANSWER_PARAMETERS) !== JSON.stringify(expectedParameters)) {{
  process.exit(13);
}}
let executionFailed = false;
try {{ await definition.execute(); }}
catch (error) {{ executionFailed = String(error).includes("interception invariant failed"); }}
if (!executionFailed) process.exit(14);

const ctx = {{ model: {{ provider: "qwen-r9700", api: "openai-completions" }} }};
const originalTool = {{
  type: "function",
  function: {{
    name: "edit",
    description: "Edit a file",
    parameters: {{ type: "object", properties: {{}} }},
  }},
}};
const staleFinal = {{
  type: "function",
  function: {{
    name: FINAL_ANSWER_TOOL_NAME,
    description: "wrong",
    parameters: {{ type: "object" }},
  }},
}};
const payload = {{
  model: "qwen3.8-27b-frozenlock",
  stream: true,
  tool_choice: "auto",
  tools: [originalTool, staleFinal, staleFinal],
  messages: [{{ role: "user", content: "work" }}],
}};
const prepared = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (payload.tool_choice !== "auto" || payload.tools.length !== 3) process.exit(15);
if (prepared.tool_choice !== "required") process.exit(16);
if (prepared.messages !== payload.messages || prepared.tools[0] !== originalTool) process.exit(17);
const finalTools = prepared.tools.filter(
  (tool) => tool?.type === "function" && tool.function?.name === FINAL_ANSWER_TOOL_NAME,
);
if (finalTools.length !== 1) process.exit(18);
if (JSON.stringify(finalTools[0].function.parameters) !== JSON.stringify(expectedParameters)) {{
  process.exit(19);
}}
if (!finalTools[0].function.description.includes("entire user-facing final response")) {{
  process.exit(20);
}}

const noToolsPayload = {{
  model: "qwen3.8-27b-frozenlock", stream: true, messages: [],
}};
const withPermanentFinal = await handlers.get("before_provider_request")(
  {{ payload: noToolsPayload }}, ctx,
);
if (withPermanentFinal.tool_choice !== "required" || withPermanentFinal.tools.length !== 1) {{
  process.exit(21);
}}
if (withPermanentFinal.tools[0].function.name !== FINAL_ANSWER_TOOL_NAME) process.exit(22);

const wrongContext = await handlers.get("before_provider_request")(
  {{ payload }},
  {{ model: {{ provider: "other", api: "openai-completions" }} }},
);
if (wrongContext !== undefined) process.exit(23);
const wrongModel = await handlers.get("before_provider_request")({{
  payload: {{ ...payload, model: "other" }},
}}, ctx);
if (wrongModel !== undefined) process.exit(24);

const base = {{
  role: "assistant",
  provider: "qwen-r9700",
  api: "openai-completions",
  model: "qwen3.8-27b-frozenlock",
  stopReason: "toolUse",
  rawStopReason: "tool_calls",
  usage: {{ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }},
  timestamp: 123,
}};
const thinking = {{ type: "thinking", thinking: "The work is complete." }};
const completedAnswer = "Done." + String.fromCharCode(10, 10) + "All checks passed.";
const finalMessage = {{
  ...base,
  content: [
    thinking,
    {{ type: "text", text: "This incidental preamble must not survive." }},
    {{
      type: "toolCall",
      id: "call-final",
      name: FINAL_ANSWER_TOOL_NAME,
      arguments: {{ answer: completedAnswer }},
    }},
  ],
}};
const converted = await handlers.get("message_end")({{ message: finalMessage }}, ctx);
if (converted?.message?.stopReason !== "stop") process.exit(25);
if (converted.message.rawStopReason !== "stop" || converted.message.endTurn !== true) {{
  process.exit(26);
}}
if (converted.message.content.length !== 2 || converted.message.content[0] !== thinking) {{
  process.exit(27);
}}
if (
  converted.message.content[1].type !== "text" ||
  converted.message.content[1].text !== completedAnswer
) process.exit(28);
if (converted.message.usage !== finalMessage.usage || converted.message.timestamp !== 123) {{
  process.exit(29);
}}
if (finalMessage.content[2].type !== "toolCall") process.exit(30);

const ordinaryFinal = {{
  ...base,
  stopReason: "stop",
  rawStopReason: "stop",
  content: [
    {{ type: "thinking", thinking: "The requested inventory is ready." }},
    {{ type: "text", text: "| Tool | Purpose |" + String.fromCharCode(10) + "|---|---|" }},
  ],
}};
const preservedOrdinaryFinal = await handlers.get("message_end")(
  {{ message: ordinaryFinal }}, ctx,
);
if (preservedOrdinaryFinal !== undefined) process.exit(31);

const realTools = {{
  ...base,
  content: [
    thinking,
    {{ type: "text", text: "I will now use the tools." }},
    {{ type: "toolCall", id: "call-1", name: "read", arguments: {{ path: "x" }} }},
    {{ type: "toolCall", id: "call-2", name: "edit", arguments: {{ path: "x" }} }},
  ],
}};
const readTool = {{
  type: "function",
  function: {{
    name: "read", description: "Read a file",
    parameters: {{ type: "object", properties: {{}} }},
  }},
}};
await handlers.get("before_provider_request")({{
  payload: {{ ...payload, tools: [readTool, originalTool] }},
}}, ctx);
const canonicalRealTools = await handlers.get("message_end")({{ message: realTools }}, ctx);
if (
  canonicalRealTools?.message?.content.length !== 3 ||
  canonicalRealTools.message.content[0] !== thinking ||
  canonicalRealTools.message.content.some((block) => block.type === "text")
) {{
  process.exit(32);
}}

const otherModelMessage = {{ ...finalMessage, model: "other" }};
if (await handlers.get("message_end")({{ message: otherModelMessage }}, ctx) !== undefined) {{
  process.exit(33);
}}
"""
    result = run_node(harness)
    assert result.returncode == 0, result.stderr


def test_structured_outcome_invalid_or_incomplete_responses_fail_closed() -> None:
    harness = f"""
import extension, {{ FINAL_ANSWER_TOOL_NAME }} from {json.dumps(EXTENSION.as_uri())};

const handlers = new Map();
extension({{
  on(name, handler) {{ handlers.set(name, handler); }},
  registerTool() {{}},
}});
const handler = handlers.get("message_end");
const base = {{
  role: "assistant",
  provider: "qwen-r9700",
  api: "openai-completions",
  model: "qwen3.8-27b-frozenlock",
  stopReason: "toolUse",
  rawStopReason: "tool_calls",
  usage: {{ input: 1, output: 1 }},
  timestamp: 123,
}};
const call = (name, args = {{}}, id = "call-1") => ({{
  type: "toolCall", id, name, arguments: args,
}});
const final = (args, id = "call-final") => call(FINAL_ANSWER_TOOL_NAME, args, id);

const invalid = [
  {{
    name: "thinking only",
    message: {{
      ...base,
      stopReason: "stop",
      content: [{{ type: "thinking", thinking: "Use edit" }}],
    }},
  }},
  {{
    name: "whitespace text",
    message: {{
      ...base,
      stopReason: "stop",
      content: [{{ type: "text", text: "  " + String.fromCharCode(10) + " " }}],
    }},
  }},
  {{ name: "no content", message: {{ ...base, stopReason: "stop", content: [] }} }},
  {{ name: "non-array content", message: {{ ...base, stopReason: "stop", content: null }} }},
  {{
    name: "final plus real",
    message: {{ ...base, content: [final({{ answer: "Done" }}), call("edit")] }},
  }},
  {{
    name: "duplicate final",
    message: {{
      ...base,
      content: [final({{ answer: "A" }}, "a"), final({{ answer: "B" }}, "b")],
    }},
  }},
  {{ name: "missing answer", message: {{ ...base, content: [final({{}})] }} }},
  {{
    name: "extra final property",
    message: {{ ...base, content: [final({{ answer: "Done", extra: true }})] }},
  }},
  {{ name: "empty answer", message: {{ ...base, content: [final({{ answer: "" }})] }} }},
  {{ name: "whitespace answer", message: {{ ...base, content: [final({{ answer: "   " }})] }} }},
  {{ name: "non-string answer", message: {{ ...base, content: [final({{ answer: 3 }})] }} }},
  {{ name: "missing call id", message: {{ ...base, content: [final({{ answer: "Done" }}, "")] }} }},
  {{ name: "malformed arguments", message: {{ ...base, content: [call("edit", "bad")] }} }},
  {{
    name: "unknown content block",
    message: {{ ...base, content: [{{ type: "image", data: "x" }}] }},
  }},
  {{ name: "length", message: {{ ...base, stopReason: "length", content: [call("edit")] }} }},
  {{ name: "pending", message: {{ ...base, stopReason: "pending", content: [call("edit")] }} }},
  {{ name: "deferred", message: {{ ...base, stopReason: "deferred", content: [call("edit")] }} }},
];

for (const [index, fixture] of invalid.entries()) {{
  const result = await handler({{ message: fixture.message }}, {{}});
  if (result?.message?.stopReason !== "error") process.exit(40 + index);
  if (result.message.rawStopReason !== "structured_outcome_violation") process.exit(70 + index);
  if (!result.message.errorMessage.includes("structured-outcome protocol violation")) {{
    process.exit(100 + index);
  }}
  const executableCalls = result.message.stopReason === "error"
    ? []
    : result.message.content.filter((block) => block.type === "toolCall");
  if (result.message.content.length !== 0 || executableCalls.length !== 0) {{
    process.exit(130 + index);
  }}
}}

for (const [index, stopReason] of ["aborted", "error"].entries()) {{
  const partial = {{
    ...base,
    stopReason,
    errorMessage: stopReason === "error" ? "transport failed" : undefined,
    content: [call("edit")],
  }};
  const result = await handler({{ message: partial }}, {{}});
  if (result?.message?.stopReason !== stopReason) process.exit(160 + index);
  if (result.message.content.length !== 0) process.exit(162 + index);
  if (stopReason === "error" && result.message.errorMessage !== "transport failed") {{
    process.exit(164);
  }}
  if (stopReason === "aborted" && !result.message.errorMessage.includes("aborted")) {{
    process.exit(165);
  }}
}}
"""
    result = run_node(harness)
    assert result.returncode == 0, result.stderr


def test_structured_outcome_rejects_request_conflicts_and_unadvertised_calls() -> None:
    harness = f"""
import extension from {json.dumps(EXTENSION.as_uri())};

const handlers = new Map();
extension({{
  on(name, handler) {{ handlers.set(name, handler); }},
  registerTool() {{}},
}});
let aborted = 0;
let shutdown = 0;
const ctx = {{
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  abort() {{ aborted += 1; }},
  shutdown() {{ shutdown += 1; }},
}};
const basePayload = {{
  model: "qwen3.8-27b-frozenlock", stream: true,
  tools: [{{
    type: "function",
    function: {{ name: "read", parameters: {{ type: "object" }} }},
  }}],
  messages: [{{ role: "user", content: "work" }}],
}};
for (const conflict of [
  {{ tool_choice: "none" }},
  {{ tool_choice: {{ type: "function", function: {{ name: "read" }} }} }},
  {{ response_format: {{ type: "json_object" }} }},
  {{ structured_outputs: {{ choice: "read" }} }},
  {{ structured_output: {{ choice: "read" }} }},
]) {{
  const rejected = await handlers.get("before_provider_request")({{
    payload: {{ ...basePayload, ...conflict }},
  }}, ctx);
  if (rejected.stream !== false || rejected.max_tokens !== 1) process.exit(10);
  if (!rejected._qwen_structured_outcome_error.includes("conflicting")) process.exit(11);
}}
if (aborted !== 5 || shutdown !== 5) process.exit(12);

await handlers.get("before_provider_request")({{ payload: basePayload }}, ctx);
const unadvertised = {{
  role: "assistant", provider: "qwen-r9700", api: "openai-completions",
  model: "qwen3.8-27b-frozenlock", stopReason: "toolUse",
  content: [{{ type: "toolCall", id: "x", name: "edit", arguments: {{}} }}],
}};
const unknown = await handlers.get("message_end")({{ message: unadvertised }}, ctx);
if (unknown?.message?.rawStopReason !== "structured_outcome_violation") process.exit(13);
if (!unknown.message.errorMessage.includes("unadvertised tool call edit")) process.exit(14);

await handlers.get("before_provider_request")({{ payload: basePayload }}, ctx);
const duplicate = {{
  ...unadvertised,
  content: [
    {{ type: "toolCall", id: "same", name: "read", arguments: {{}} }},
    {{ type: "toolCall", id: "same", name: "read", arguments: {{}} }},
  ],
}};
const repeated = await handlers.get("message_end")({{ message: duplicate }}, ctx);
if (!repeated.message.errorMessage.includes("duplicate structured tool-call identifiers")) {{
  process.exit(15);
}}

await handlers.get("before_provider_request")({{ payload: basePayload }}, ctx);
const wrongStop = {{
  ...unadvertised,
  stopReason: "stop",
  content: [{{ type: "toolCall", id: "read-1", name: "read", arguments: {{}} }}],
}};
const stopped = await handlers.get("message_end")({{ message: wrongStop }}, ctx);
if (!stopped.message.errorMessage.includes("did not end with toolUse")) process.exit(16);
"""
    result = run_node(harness)
    assert result.returncode == 0, result.stderr


def test_structured_outcome_capture_is_create_only_exact_and_fail_closed(tmp_path: Path) -> None:
    capture = tmp_path / "provider-payload.json"
    tmp_path.chmod(0o700)
    harness = f"""
import extension from {json.dumps(EXTENSION.as_uri())};

const handlers = new Map();
extension({{
  on(name, handler) {{ handlers.set(name, handler); }},
  registerTool() {{}},
}});
let aborted = 0;
let shutdown = 0;
const ctx = {{
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  abort() {{ aborted += 1; }},
  shutdown() {{ shutdown += 1; }},
}};
const payload = {{
  model: "qwen3.8-27b-frozenlock", stream: true,
  tools: [{{
    type: "function",
    function: {{ name: "read", parameters: {{ type: "object" }} }},
  }}],
  messages: [{{ role: "user", content: "work" }}],
}};
const first = await handlers.get("before_provider_request")({{ payload }}, ctx);
const second = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (first.tool_choice !== "required" || JSON.stringify(first) !== JSON.stringify(second)) {{
  process.exit(10);
}}
if (aborted !== 0 || shutdown !== 0) process.exit(11);
"""
    environment = os.environ.copy()
    environment["QWEN_PI_STRUCTURED_OUTCOME_CAPTURE_PATH"] = str(capture)
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr
    captured = json.loads(capture.read_text(encoding="utf-8"))
    assert captured["tool_choice"] == "required"
    assert [tool["function"]["name"] for tool in captured["tools"]] == [
        "read",
        "qwen_final_answer",
    ]
    assert capture.stat().st_mode & 0o777 == 0o600

    capture.write_text("{}\n", encoding="utf-8")
    failed = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert failed.returncode != 0


def test_outcome_prompt_abi_is_pinned_isolated_and_orders_fixed_slot_last() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")
    extension_payload = EXTENSION.read_bytes()
    extension_sha = hashlib.sha256(extension_payload).hexdigest()
    probe_payload = PROBE.read_bytes()
    probe_sha = hashlib.sha256(probe_payload).hexdigest()
    assert "readonly OUTCOME_PROMPT_ABI='searchtool-toolarchive-outcome-v1'" in source
    assert f"readonly OUTCOME_EXTENSION_SHA256='{extension_sha}'" in source
    assert f"readonly OUTCOME_EXTENSION_BYTES='{len(extension_payload)}'" in source
    assert f"readonly OUTCOME_PROBE_SHA256='{probe_sha}'" in source
    assert f"readonly OUTCOME_PROBE_BYTES='{len(probe_payload)}'" in source
    assert '.schema == "urn:qwen-r9700:structured-outcome-probe:v2"' in source
    assert ".response_shape.content == .output_shape.discarded_visible_content" in source
    assert "[.calls[].name] == [.response_shape.tool_calls[].name]" in source
    assert 'structured_outcome_extension="$project_root/integrations/pi/' in source
    assert "pi_environment+=('QWEN_PI_STRUCTURED_OUTCOME=1')" in source
    outcome_append = 'pi_extensions+=(--extension "$structured_outcome_extension")'
    fixed_append = 'pi_extensions+=(--extension "$fixed_slot_resume_extension")'
    assert source.index(outcome_append) < source.index(fixed_append)
    assert source.count(fixed_append) == 1
    assert 'pi_extensions=(\n\t\t--extension "$fixed_slot_resume_extension"' not in source
    compactor = (ROOT / "scripts" / "qwen-compaction-snapshot-transaction").read_text(
        encoding="utf-8"
    )
    assert "qwen-structured-outcome" not in compactor
    controller_done = "snapshot bootstrap durably committed and independently authenticated"
    live_probe = "qualifying required structured outcomes against the exact authenticated prompt"
    capture_authenticated = "snapshot_capture_authenticated=1"
    assert (
        source.index(controller_done)
        < source.index(live_probe)
        < source.index(capture_authenticated, source.index(live_probe))
    )

    dry_run = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--live62",
            "--snapshot-prompt-abi",
            "searchtool-toolarchive-outcome-v1",
            "--session",
            "/tmp/pi-session-placeholder.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert dry_run.returncode == 0, dry_run.stderr
    assert "snapshot prompt ABI: searchtool-toolarchive-outcome-v1" in dry_run.stdout


def test_structured_outcome_keeps_premature_action_guard_before_text_fallback() -> None:
    harness = f"""
import guard from {json.dumps(GUARD.as_uri())};
import outcome from {json.dumps(EXTENSION.as_uri())};

const guardHandlers = new Map();
const outcomeHandlers = new Map();
guard({{ on(name, handler) {{ guardHandlers.set(name, handler); }} }});
outcome({{
  on(name, handler) {{ outcomeHandlers.set(name, handler); }},
  registerTool() {{}},
}});
const ctx = {{
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  mode: "tui",
  ui: {{ setStatus() {{}} }},
}};
const payload = {{
  model: "qwen3.8-27b-frozenlock", stream: true,
  temperature: 0, top_p: 1, top_k: 1, messages: [],
}};
await guardHandlers.get("before_provider_request")({{ payload }}, ctx);
const announced = {{
  role: "assistant", provider: "qwen-r9700", api: "openai-completions",
  model: "qwen3.8-27b-frozenlock",
  stopReason: "stop", content: [{{ type: "text", text: "Now I'll edit the file:" }}],
}};
const guarded = await guardHandlers.get("message_end")({{ message: announced }}, ctx);
if (guarded?.message?.rawStopReason !== "premature_action_stop") process.exit(10);
const rejected = await outcomeHandlers.get("message_end")(
  {{ message: guarded.message }}, ctx,
);
if (rejected?.message?.rawStopReason !== "premature_action_stop") process.exit(11);

const completed = {{
  ...announced,
  content: [{{ type: "text", text: "The implementation is complete and all tests pass." }}],
}};
const untouched = await guardHandlers.get("message_end")({{ message: completed }}, ctx);
if (untouched !== undefined) process.exit(12);
const accepted = await outcomeHandlers.get("message_end")({{ message: completed }}, ctx);
if (accepted !== undefined) process.exit(13);

await guardHandlers.get("before_provider_request")({{ payload }}, ctx);
const repeated = {{
  ...announced, stopReason: "error", rawStopReason: "repetition",
  errorMessage: "Provider finish_reason: repetition",
}};
const blocked = await guardHandlers.get("message_end")({{ message: repeated }}, ctx);
if (blocked?.message?.rawStopReason !== "repetition") process.exit(14);
"""
    environment = os.environ.copy()
    environment["QWEN_PI_STRUCTURED_OUTCOME"] = "1"
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr
