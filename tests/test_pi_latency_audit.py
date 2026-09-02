from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "integrations" / "pi" / "qwen-latency-audit.mjs"
LAUNCHER = ROOT / "scripts" / "pi-remote-qwen"


def test_launcher_loads_latency_audit_only_when_requested() -> None:
    launcher = LAUNCHER.read_text(encoding="utf-8")
    assert (
        'latency_audit_extension="$project_root/integrations/pi/qwen-latency-audit.mjs"' in launcher
    )
    assert 'pi_extensions+=(--extension "$latency_audit_extension")' in launcher
    assert launcher.count("QWEN_PI_LATENCY_AUDIT_FILE") == 4


def test_latency_audit_records_request_tool_and_first_data_boundaries(tmp_path: Path) -> None:
    audit = tmp_path / "latency.jsonl"
    extension_url = EXTENSION.as_uri()
    harness = f"""
import auditExtension from {json.dumps(extension_url)};
let now = 1000;
Object.defineProperty(globalThis, "performance", {{
  value: {{ now() {{ return now; }} }}, configurable: true,
}});
const handlers = new Map();
auditExtension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const ctx = {{ getContextUsage() {{ return {{ tokens: 179217 }}; }} }};
await handlers.get("agent_start")({{}}, ctx);
now = 1010;
await handlers.get("before_provider_request")({{}}, ctx);
now = 1020;
await handlers.get("after_provider_response")({{}}, ctx);
now = 5010;
await handlers.get("message_update")({{
  assistantMessageEvent: {{
    type: "toolcall_delta", partial: {{ usage: {{ output: 4 }} }},
  }},
}}, ctx);
now = 5100;
await handlers.get("tool_execution_start")({{ toolCallId: "call-1", toolName: "bash" }}, ctx);
now = 5110;
await handlers.get("tool_result")({{
  toolCallId: "call-1", toolName: "bash", isError: false,
  content: [{{ type: "text", text: "abc" }}],
}}, ctx);
now = 5120;
await handlers.get("message_end")({{
  message: {{ role: "assistant", stopReason: "toolUse", usage: {{ output: 8 }} }},
}}, ctx);
now = 5130;
await handlers.get("turn_end")({{}}, ctx);
now = 5140;
await handlers.get("session_shutdown")({{}}, ctx);
"""
    environment = os.environ.copy()
    environment["QWEN_PI_LATENCY_AUDIT_FILE"] = str(audit)
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr

    records = [json.loads(line) for line in audit.read_text().splitlines()]
    assert [record["event"] for record in records] == [
        "agent_start",
        "before_provider_request",
        "after_provider_response",
        "first_model_data",
        "tool_execution_start",
        "tool_result",
        "message_end",
        "turn_end",
        "session_shutdown",
    ]
    assert records[1]["request_ordinal"] == 1
    assert records[3] == {
        **records[3],
        "event": "first_model_data",
        "monotonic_ms": 5010,
        "output_tokens": 4,
        "request_ordinal": 1,
        "update_type": "toolcall_delta",
    }
    assert records[4]["tool_name"] == "bash"
    assert records[5]["is_error"] is False
    assert records[5]["model_visible_bytes"] == 3
    assert audit.stat().st_mode & 0o777 == 0o600


def test_latency_audit_is_inert_without_explicit_file() -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
import auditExtension from {json.dumps(extension_url)};
let registrations = 0;
auditExtension({{ on() {{ registrations += 1; }} }});
if (registrations !== 0) process.exit(2);
"""
    environment = os.environ.copy()
    environment.pop("QWEN_PI_LATENCY_AUDIT_FILE", None)
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr


def test_latency_audit_appends_to_one_existing_protected_file(tmp_path: Path) -> None:
    audit = tmp_path / "latency.jsonl"
    audit.write_text('{"event":"prior"}\n', encoding="utf-8")
    audit.chmod(0o600)
    extension_url = EXTENSION.as_uri()
    harness = f"""
import auditExtension from {json.dumps(extension_url)};
const handlers = new Map();
auditExtension({{ on(name, handler) {{ handlers.set(name, handler); }} }});
await handlers.get("agent_start")({{}}, {{ getContextUsage() {{ return {{ tokens: 7 }}; }} }});
await handlers.get("session_shutdown")({{}}, {{ getContextUsage() {{ return {{ tokens: 7 }}; }} }});
"""
    environment = os.environ.copy()
    environment["QWEN_PI_LATENCY_AUDIT_FILE"] = str(audit)
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr
    records = [json.loads(line) for line in audit.read_text().splitlines()]
    assert [record["event"] for record in records] == [
        "prior",
        "agent_start",
        "session_shutdown",
    ]


def test_latency_audit_rejects_symlink_or_wrong_mode(tmp_path: Path) -> None:
    extension_url = EXTENSION.as_uri()
    harness = f"""
import auditExtension from {json.dumps(extension_url)};
auditExtension({{ on() {{}} }});
"""
    protected = tmp_path / "protected.jsonl"
    protected.touch(mode=0o600)
    unsafe = tmp_path / "unsafe.jsonl"
    unsafe.symlink_to(protected)
    for path in (unsafe, protected):
        if path == protected:
            path.chmod(0o644)
        environment = os.environ.copy()
        environment["QWEN_PI_LATENCY_AUDIT_FILE"] = str(path)
        result = subprocess.run(
            ["node", "--input-type=module", "--eval", harness],
            check=False,
            capture_output=True,
            text=True,
            env=environment,
        )
        assert result.returncode != 0
