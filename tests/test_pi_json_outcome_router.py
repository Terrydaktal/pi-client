from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "integrations" / "pi" / "qwen-json-outcome-router.mjs"
LAUNCHER = ROOT / "scripts" / "pi-remote-qwen-aggressive"


def run_node(script: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["node", "--input-type=module", "--eval", script],
        check=False,
        capture_output=True,
        text=True,
    )


def test_router_forces_json_schema_and_preserves_prompt_inputs() -> None:
    harness = f"""
import extension from {json.dumps(EXTENSION.as_uri())};
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const tools = [{{
  type: "function",
  function: {{
    name: "bash",
    description: "run",
    parameters: {{
      type: "object",
      properties: {{ command: {{ type: "string", minLength: 1 }} }},
      required: ["command"],
    }},
  }},
}}];
const messages = [{{ role: "user", content: "work" }}];
const payload = {{
  model: "qwen3.8-27b-hauhau-delta-aggressive",
  stream: true,
  temperature: 0,
  top_p: 1,
  top_k: 1,
  tool_choice: "auto",
  tools,
  messages,
}};
const ctx = {{ model: {{ provider: "qwen-r9700", api: "openai-completions" }} }};
const result = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (result.messages !== messages || result.tools !== tools) process.exit(10);
if (result.tool_choice !== "none") process.exit(11);
if (result.response_format?.type !== "json_schema") process.exit(12);
if (result.response_format.json_schema.strict !== true) process.exit(13);
const branches = result.response_format.json_schema.schema.oneOf;
if (branches.length !== 2) process.exit(14);
if (branches[0].properties.name.const !== "bash") process.exit(15);
if (branches[0].properties.arguments.additionalProperties !== false) process.exit(16);
if (branches[1].properties.kind.const !== "final") process.exit(17);
if (payload.response_format !== undefined || payload.tool_choice !== "auto") process.exit(18);
const wrong = await handlers.get("before_provider_request")(
  {{ payload: {{ ...payload, model: "unrelated" }} }}, ctx,
);
if (wrong !== undefined) process.exit(19);
"""
    result = run_node(harness)
    assert result.returncode == 0, result.stderr


def test_router_converts_valid_tool_and_final_outcomes() -> None:
    harness = f"""
import extension, {{
  OUTCOME_FINAL_STOP_REASON,
  OUTCOME_TOOL_STOP_REASON,
}} from {json.dumps(EXTENSION.as_uri())};
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const ctx = {{ model: {{ provider: "qwen-r9700", api: "openai-completions" }} }};
const tool = {{
  type: "function",
  function: {{
    name: "bash",
    parameters: {{
      type: "object",
      properties: {{ command: {{ type: "string", minLength: 1 }} }},
      required: ["command"],
      additionalProperties: false,
    }},
  }},
}};
const prepare = () => handlers.get("before_provider_request")({{
  payload: {{
    model: "qwen3.8-27b-hauhau-delta-aggressive",
    stream: true,
    tools: [tool],
    messages: [],
  }},
}}, ctx);
const base = {{
  role: "assistant",
  provider: "qwen-r9700",
  api: "openai-completions",
  model: "qwen3.8-27b-hauhau-delta-aggressive",
  responseId: "response-1",
  stopReason: "stop",
  rawStopReason: "stop",
  usage: {{ input: 9, output: 3 }},
}};
const thinking = {{ type: "thinking", thinking: "I need the endpoint." }};
await prepare();
const rawTool = JSON.stringify({{
  kind: "tool", name: "bash", arguments: {{ command: "printf ok" }},
}});
const convertedTool = await handlers.get("message_end")({{
  message: {{ ...base, content: [thinking, {{ type: "text", text: rawTool }}] }},
}}, ctx);
const toolMessage = convertedTool?.message;
if (toolMessage?.stopReason !== "toolUse") process.exit(20);
if (toolMessage.rawStopReason !== OUTCOME_TOOL_STOP_REASON) process.exit(21);
if (
  toolMessage.content[0] !== thinking ||
  toolMessage.content[1].type !== "toolCall"
) process.exit(22);
if (toolMessage.content[1].name !== "bash") process.exit(23);
if (toolMessage.content[1].arguments.command !== "printf ok") process.exit(24);
if (!toolMessage.content[1].id.startsWith("qwen_outcome_")) process.exit(25);
await prepare();
const answer = "Complete.\\n\\nEverything passed.";
const convertedFinal = await handlers.get("message_end")({{
  message: {{
    ...base,
    responseId: "response-2",
    content: [thinking, {{ type: "text", text: JSON.stringify({{ kind: "final", answer }}) }}],
  }},
}}, ctx);
const finalMessage = convertedFinal?.message;
if (finalMessage?.stopReason !== "stop") process.exit(26);
if (finalMessage.rawStopReason !== OUTCOME_FINAL_STOP_REASON) process.exit(27);
if (
  finalMessage.content[0] !== thinking ||
  finalMessage.content[1].text !== answer
) process.exit(28);
if (finalMessage.endTurn !== true || finalMessage.usage !== base.usage) process.exit(29);
"""
    result = run_node(harness)
    assert result.returncode == 0, result.stderr


def test_router_rejects_malformed_outcomes_and_conflicts() -> None:
    harness = f"""
import extension from {json.dumps(EXTENSION.as_uri())};
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
let aborted = 0;
let shutdown = 0;
const ctx = {{
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  abort() {{ aborted += 1; }},
  shutdown() {{ shutdown += 1; }},
}};
const tool = {{
  type: "function",
  function: {{
    name: "read",
    parameters: {{
      type: "object",
      properties: {{ path: {{ type: "string" }} }},
      required: ["path"],
      additionalProperties: false,
    }},
  }},
}};
const payload = {{
  model: "qwen3.8-27b-hauhau-delta-aggressive", stream: true, tools: [tool], messages: [],
}};
const base = {{
  role: "assistant", provider: "qwen-r9700", api: "openai-completions",
  model: payload.model, stopReason: "stop", content: [],
}};
for (const content of [
  "not json",
  JSON.stringify({{ kind: "tool", name: "read", arguments: {{}} }}),
  JSON.stringify({{ kind: "tool", name: "write", arguments: {{ path: "x" }} }}),
  JSON.stringify({{ kind: "final", answer: "" }}),
  JSON.stringify({{ kind: "final", answer: "done", extra: 1 }}),
]) {{
  await handlers.get("before_provider_request")({{ payload }}, ctx);
  const result = await handlers.get("message_end")({{
    message: {{ ...base, content: [{{ type: "text", text: content }}] }},
  }}, ctx);
  if (result?.message?.stopReason !== "error") process.exit(30);
  if (result.message.rawStopReason !== "json_outcome_protocol_violation") process.exit(31);
  if (result.message.content.length !== 0) process.exit(32);
}}
const conflict = await handlers.get("before_provider_request")({{
  payload: {{ ...payload, response_format: {{ type: "json_object" }} }},
}}, ctx);
if (conflict.stream !== false || !conflict._qwen_json_outcome_error) process.exit(33);
if (aborted !== 1 || shutdown !== 1) process.exit(34);
"""
    result = run_node(harness)
    assert result.returncode == 0, result.stderr


def test_router_preserves_provider_errors_but_scrubs_partial_content() -> None:
    harness = f"""
import extension from {json.dumps(EXTENSION.as_uri())};
const handlers = new Map();
extension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const ctx = {{ model: {{ provider: "qwen-r9700", api: "openai-completions" }} }};
await handlers.get("before_provider_request")({{
  payload: {{
    model: "qwen3.8-27b-hauhau-delta-aggressive", stream: true, tools: [], messages: [],
  }},
}}, ctx);
const message = {{
  role: "assistant", provider: "qwen-r9700", api: "openai-completions",
  model: "qwen3.8-27b-hauhau-delta-aggressive", stopReason: "error",
  rawStopReason: "provider_error", errorMessage: "transport lost",
  content: [{{ type: "text", text: "partial" }}],
}};
const result = await handlers.get("message_end")({{ message }}, ctx);
if (result?.message?.stopReason !== "error") process.exit(40);
if (
  result.message.errorMessage !== "transport lost" ||
  result.message.content.length !== 0
) process.exit(41);
"""
    result = run_node(harness)
    assert result.returncode == 0, result.stderr


def test_aggressive_launcher_pins_and_orders_router_before_guards_and_fixed_slot() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")
    payload = EXTENSION.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    assert f"readonly JSON_OUTCOME_ROUTER_SHA256='{digest}'" in source
    assert f"readonly JSON_OUTCOME_ROUTER_BYTES='{len(payload)}'" in source
    integrity = '--extension "$tool_call_integrity_extension"'
    router = '--extension "$json_outcome_router_extension"'
    repetition = '--extension "$repetition_guard_extension"'
    fixed = 'extensions+=(--extension "$fixed_slot_resume_extension")'
    assert source.index(integrity) < source.index(router) < source.index(repetition)
    assert source.index(router) < source.index(fixed)
