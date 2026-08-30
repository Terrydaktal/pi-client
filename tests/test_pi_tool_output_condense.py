import json
import os
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PI_DIR = ROOT / "integrations" / "pi"
EXTENSION = PI_DIR / "qwen-tool-output-condense.mjs"
LAUNCHER = ROOT / "scripts" / "pi-remote-qwen"


def test_launcher_loads_tool_output_condensation_extension() -> None:
    launcher = LAUNCHER.read_text(encoding="utf-8")
    extension = EXTENSION.read_text(encoding="utf-8")

    definition = (
        'tool_output_condense_extension="$project_root/integrations/pi/'
        'qwen-tool-output-condense.mjs"'
    )
    invocation = '--extension "$tool_output_condense_extension"'
    progress = '--extension "$progress_extension"'
    repetition = '--extension "$repetition_guard_extension"'

    assert definition in launcher
    assert launcher.count(invocation) == 1
    assert launcher.index(progress) < launcher.index(invocation) < launcher.index(repetition)
    assert 'pi.on("tool_result"' in extension
    assert 'pi.on("tool_execution_start"' in extension
    assert 'pi.on("before_agent_start"' in extension
    assert "rg with a narrow pattern" in extension
    assert "jq projections" in extension
    assert "sed -n" in extension


def test_tool_result_condensation_lifecycle(tmp_path: Path) -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
import {{ chmodSync, readFileSync, statSync, writeFileSync }} from "node:fs";
import condense, {{ DEFAULT_MAX_CONTEXT_BYTES }} from {json.dumps(extension_url)};

let now = 1000;
Object.defineProperty(globalThis, "performance", {{
  value: {{ now() {{ return now; }} }},
  configurable: true,
}});

const handlers = new Map();
condense({{ on(name, handler) {{ handlers.set(name, handler); }} }});

const ctx = {{ model: {{ provider: "qwen-r9700" }} }};
delete process.env.QWEN_PI_FIXED_SLOT_RESUME;
const prompt = await handlers.get("before_agent_start")({{
  systemPrompt: "base prompt",
}}, ctx);
if (!prompt.systemPrompt.includes("Qwen bounded tool-output discipline")) process.exit(9);
if (!prompt.systemPrompt.includes("rg with a narrow pattern")) process.exit(10);
const duplicate = await handlers.get("before_agent_start")({{
  systemPrompt: prompt.systemPrompt,
}}, ctx);
if (duplicate !== undefined) process.exit(11);

process.env.QWEN_PI_FIXED_SLOT_RESUME = "1";
const snapshotPrompt = await handlers.get("before_agent_start")({{
  systemPrompt: "snapshot-bound prompt",
}}, ctx);
if (snapshotPrompt !== undefined) process.exit(27);
delete process.env.QWEN_PI_FIXED_SLOT_RESUME;

const small = {{
  toolName: "bash",
  toolCallId: "small",
  input: {{ command: "printf short" }},
  content: [{{ type: "text", text: "short" }}],
  details: undefined,
  isError: false,
}};
await handlers.get("tool_execution_start")({{ toolCallId: "small" }});
if (await handlers.get("tool_result")(small) !== undefined) process.exit(12);

const lines = [];
for (let index = 1; index <= 180; index += 1) {{
  if (index === 91) lines.push("WARNING: bounded diagnostic marker");
  else lines.push(`line-${{String(index).padStart(3, "0")}} ${{"x".repeat(35)}}`);
}}
const fullText = lines.join("\\n") + "\\n";
await handlers.get("tool_execution_start")({{ toolCallId: "large/call" }});
now = 2750;
const large = await handlers.get("tool_result")({{
  toolName: "bash",
  toolCallId: "large/call",
  input: {{ command: "large-output" }},
  content: [{{ type: "text", text: fullText }}],
  details: undefined,
  isError: false,
}});
const summary = large.content[0].text;
if (Buffer.byteLength(summary, "utf8") > DEFAULT_MAX_CONTEXT_BYTES) process.exit(13);
if (!summary.includes("Exit status: 0")) process.exit(14);
if (!summary.includes("Duration: 1.75 s")) process.exit(15);
if (!summary.includes("Original size: 180 lines")) process.exit(16);
if (!summary.includes("91: WARNING: bounded diagnostic marker")) process.exit(17);
if (!summary.includes("1: line-001") || !summary.includes("180: line-180")) process.exit(18);
const retained = summary.match(/Full output: (.+)/)?.[1];
if (!retained || readFileSync(retained, "utf8") !== fullText) process.exit(19);
if ((statSync(retained).mode & 0o777) !== 0o600) process.exit(20);
if (large.details.fullOutputPath !== retained) process.exit(21);

const piRetained = {json.dumps(str(tmp_path / "pi-retained.log"))};
const original = Array.from({{ length: 2500 }}, (_, index) =>
  index === 1200 ? "ERROR: original retained failure" : `retained-${{index + 1}}`
).join("\\n") + "\\n";
writeFileSync(piRetained, original, {{ mode: 0o600 }});
chmodSync(piRetained, 0o600);
await handlers.get("tool_execution_start")({{ toolCallId: "pi-path" }});
now = 4000;
const fromPiPath = await handlers.get("tool_result")({{
  toolName: "bash",
  toolCallId: "pi-path",
  input: {{ command: "retained-output" }},
  content: [{{ type: "text", text: "truncated tail\\n\\nCommand exited with code 7" }}],
  details: {{ fullOutputPath: piRetained }},
  isError: true,
}});
const piSummary = fromPiPath.content[0].text;
if (!piSummary.includes("Original size: 2500 lines")) process.exit(22);
if (!piSummary.includes("ERROR: original retained failure")) process.exit(23);
if (!piSummary.includes(`Full output: ${{piRetained}}`)) process.exit(24);
if (!piSummary.includes("Exit status: 7")) process.exit(25);

const image = {{
  toolName: "read",
  toolCallId: "image",
  content: [{{ type: "image", mimeType: "image/png", data: "AA==" }}],
  details: undefined,
  isError: false,
}};
if (await handlers.get("tool_result")(image) !== undefined) process.exit(26);

await handlers.get("agent_settled")();
await handlers.get("session_shutdown")();
"""
    environment = dict(os.environ)
    environment["QWEN_PI_TOOL_RESULT_DIR"] = str(tmp_path / "retained")
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )

    assert result.returncode == 0, result.stderr
