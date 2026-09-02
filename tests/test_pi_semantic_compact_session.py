from __future__ import annotations

import hashlib
import json
import os
import runpy
import signal
import stat
import struct
import subprocess
import time
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PROGRAM = ROOT / "scripts/pi-semantic-compact-session"


def test_snapshot_digest_is_length_bound_without_changing_summary_journal_abi() -> None:
    namespace = runpy.run_path(str(PROGRAM), run_name="semantic_compaction_digest")
    tokens = [0, 1, 0xFFFFFFFF, 42]
    domain = b"qwen-r9700-token-ids-u32be-v1\0"

    summary_digest = hashlib.sha256(domain)
    snapshot_digest = hashlib.sha256(domain)
    snapshot_digest.update(struct.pack(">Q", len(tokens)))
    for token in tokens:
        encoded = struct.pack(">I", token)
        summary_digest.update(encoded)
        snapshot_digest.update(encoded)

    assert namespace["token_ids_digest"](tokens) == summary_digest.hexdigest()
    assert namespace["snapshot_token_ids_digest"](tokens) == snapshot_digest.hexdigest()
    assert summary_digest.hexdigest() != snapshot_digest.hexdigest()

    summary = b"### Goal\nPreserve the exact state."
    export = {"placeholder_sha256": hashlib.sha256(summary).hexdigest()}
    receipt = {
        "prefix_token_ids_sha256": snapshot_digest.hexdigest(),
        "prompt_tokens": len(tokens),
    }
    assert (
        namespace["authenticate_successor_pipeline_prompt"](tokens, export, summary, receipt)
        == snapshot_digest.hexdigest()
    )

    receipt["prefix_token_ids_sha256"] = summary_digest.hexdigest()
    with pytest.raises(
        namespace["SemanticCompactionError"],
        match="prefilled successor differs",
    ):
        namespace["authenticate_successor_pipeline_prompt"](tokens, export, summary, receipt)


def test_successor_tokenizer_preserves_provider_json_key_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    namespace = runpy.run_path(str(PROGRAM), run_name="semantic_compaction_tokenizer_order")
    payload = {
        "model": "qwen3.8-27b-frozenlock",
        "messages": [{"role": "user", "content": "continue"}],
        "tools": [
            {
                "type": "function",
                "function": {
                    "name": "search",
                    "description": "Search",
                    "parameters": {
                        "type": "object",
                        "properties": {"query": {"type": "string", "description": "Query"}},
                        "required": ["query"],
                    },
                },
            }
        ],
    }
    payload_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    sorted_bytes = json.dumps(
        payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    ).encode()
    assert payload_bytes != sorted_bytes
    export = {
        "schema": "urn:qwen-r9700:compaction-successor-payload-template:v1",
        "payload": payload,
        "payload_bytes": len(payload_bytes),
        "payload_sha256": hashlib.sha256(payload_bytes).hexdigest(),
    }

    class Response:
        def __enter__(self) -> Response:
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def read(self) -> bytes:
            return b'{"tokens":[1,2,3]}'

    def fake_urlopen(request: urllib.request.Request, *, timeout: int) -> Response:
        assert timeout == 60
        assert request.full_url == "http://127.0.0.1:8011/tokenize"
        assert request.data == payload_bytes
        assert request.data != sorted_bytes
        return Response()

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    tokens, observed_export = namespace["tokenize_successor_payload"](
        "http://127.0.0.1:8011/v1", json.dumps(export, separators=(",", ":")).encode()
    )
    assert tokens == [1, 2, 3]
    assert observed_export == export


def test_successor_resume_probe_requires_the_first_user_turn_to_extend_the_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    namespace = runpy.run_path(str(PROGRAM), run_name="semantic_compaction_resume_probe")
    cached = list(range(100))
    replay_tokens = 90
    expected_digest = namespace["snapshot_token_ids_digest"](cached[:replay_tokens])
    export = {
        "payload": {
            "model": "qwen3.8-27b-frozenlock",
            "messages": [{"role": "user", "content": "checkpoint"}],
        }
    }
    head = {
        "replay_boundary_tokens": replay_tokens,
        "replay_prefix_token_ids_sha256": expected_digest,
    }
    resumed = [*cached[:95], 500, 501, 502]

    class Response:
        def __init__(self, tokens: list[int]) -> None:
            self.tokens = tokens

        def __enter__(self) -> Response:
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def read(self) -> bytes:
            return json.dumps({"tokens": self.tokens}).encode()

    def compatible_urlopen(request: urllib.request.Request, *, timeout: int) -> Response:
        assert timeout == 60
        request_payload = json.loads(request.data or b"")
        assert request_payload["messages"][-1] == {
            "role": "user",
            "content": "qwen-r9700 prefix-continuation probe",
        }
        return Response(resumed)

    monkeypatch.setattr(urllib.request, "urlopen", compatible_urlopen)
    evidence = namespace["authenticate_successor_resume_compatibility"](
        "http://127.0.0.1:8011/v1", export, cached, head
    )
    assert evidence["common_prefix_tokens"] == 95
    assert evidence["replay_boundary_tokens"] == replay_tokens
    assert evidence["replay_prefix_token_ids_sha256"] == expected_digest

    incompatible = cached.copy()
    incompatible[50] += 1
    monkeypatch.setattr(
        urllib.request,
        "urlopen",
        lambda _request, *, timeout: Response(incompatible),
    )
    with pytest.raises(
        namespace["SemanticCompactionError"],
        match="not prefix-compatible",
    ):
        namespace["authenticate_successor_resume_compatibility"](
            "http://127.0.0.1:8011/v1", export, cached, head
        )


def history_recovery_suffix(output: Path | None = None) -> bytes:
    namespace = runpy.run_path(str(PROGRAM), run_name="semantic_compaction_suffix")
    query_program = (
        output / "semantic-compaction/qwen-compacted-history-query"
        if output is not None
        else ROOT / "scripts/qwen-compacted-history-query"
    )
    return namespace["format_history_recovery"](query_program)


def session_payload() -> bytes:
    records = [
        {
            "type": "session",
            "id": "01940001-0000-7000-8000-000000000001",
            "version": 3,
            "cwd": str(ROOT),
        },
        {
            "type": "message",
            "id": "u1",
            "parentId": None,
            "timestamp": "2026-09-02T00:00:00.000Z",
            "message": {"role": "user", "content": [{"type": "text", "text": "Inspect it."}]},
        },
        {
            "type": "message",
            "id": "a1",
            "parentId": "u1",
            "timestamp": "2026-09-02T00:00:01.000Z",
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": "The evidence is authenticated."}],
                "provider": "qwen-r9700",
                "model": "qwen3.8-27b-frozenlock",
                "usage": {"input": 1000, "output": 20},
                "stopReason": "stop",
            },
        },
    ]
    return b"".join(
        json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
        for record in records
    )


def compaction_entry(output: Path | None = None) -> dict[str, object]:
    summary = (
        "### Goal\nPreserve the authenticated evidence." + history_recovery_suffix(output).decode()
    )
    return {
        "details": {
            "modifiedFiles": [],
            "readFiles": [],
            "schema": "urn:qwen-r9700:prefix-compatible-semantic-summary:v1",
            "strategy": "snapshot-prefix-continuation",
            "summary_sha256": hashlib.sha256(summary.encode()).hexdigest(),
        },
        "firstKeptEntryId": "u1",
        "fromHook": True,
        "id": "compact1",
        "parentId": "a1",
        "summary": summary,
        "timestamp": "2026-09-02T00:00:02.000Z",
        "tokensBefore": 1000,
        "type": "compaction",
        "usage": {"input": 1000, "output": 30},
    }


def successor_export_records(parent_id: str) -> list[dict[str, object]]:
    return [
        {
            "content": "successor payload export transport control",
            "customType": "qwen-compaction-successor-payload-export-v1",
            "display": False,
            "id": "payload-export-control",
            "parentId": parent_id,
            "type": "custom_message",
        },
        {
            "id": "payload-export-result",
            "message": {
                "content": [],
                "errorMessage": "Request aborted",
                "model": "qwen3.8-27b-frozenlock",
                "provider": "qwen-r9700",
                "role": "assistant",
                "stopReason": "aborted",
            },
            "parentId": "payload-export-control",
            "type": "message",
        },
    ]


def test_summary_process_loads_the_complete_snapshot_prompt_capsule() -> None:
    source = PROGRAM.read_text(encoding="utf-8")
    start = source.index("def run_pi_summary(")
    end = source.index("\ndef run_pi_compaction(", start)
    summary_runtime = source[start:end]
    expected_order = [
        "FIXED_SLOT_EXTENSION",
        "PROGRESS_EXTENSION",
        "TOOL_OUTPUT_CONDENSE_EXTENSION",
        "REPETITION_EXTENSION",
        "REHYDRATE_EXTENSION",
        "SEARCHTOOL_EXTENSION",
    ]
    positions = [summary_runtime.index(name) for name in expected_order]
    assert positions == sorted(positions)
    assert summary_runtime.count("TOOL_OUTPUT_CONDENSE_EXTENSION") == 1
    namespace = runpy.run_path(str(PROGRAM), run_name="semantic_compaction_contract")
    assert namespace["TOOLARCHIVE_V1_TOOL_NAMES"] == [
        "read",
        "bash",
        "edit",
        "write",
        "qwen_rehydrate_tool_turn",
        "search",
        "fetch",
        "extract",
    ]


def write_fake_pi(
    path: Path,
    counter: Path,
    *,
    fail: bool = False,
    failure_gate: Path | None = None,
    assistant_tool_call: bool = False,
    assistant_stop_reason: str = "stop",
    completion_marker: bool = True,
    completion_marker_gate: Path | None = None,
    hang_summary: bool = False,
    hang_summary_gate: Path | None = None,
    hang_compaction_after_append: bool = False,
    hang_compaction_gate: Path | None = None,
    provider_output_tokens: int = 600,
    summary_prefix: str = "",
    rpc_trims_summary: bool = False,
) -> None:
    summary_text = summary_prefix + "### Goal\nPreserve the authenticated evidence."
    path.write_text(
        f"""#!/usr/bin/env python3
import hashlib
import json
import os
import pathlib
import sys
import time

counter = pathlib.Path({str(counter)!r})
counter.write_text(str(int(counter.read_text()) + 1 if counter.exists() else 1))
failure_gate = {(str(failure_gate) if failure_gate is not None else "")!r}
if {fail!r} or (failure_gate and not pathlib.Path(failure_gate).exists()):
    raise SystemExit(91)
session = pathlib.Path(sys.argv[sys.argv.index('--session') + 1])
existing_records = [json.loads(line) for line in session.read_text().splitlines()]
current_parent = existing_records[-1]['id']
command = json.loads(sys.stdin.readline())
if command['type'] == 'set_auto_compaction':
    assert command == {{
        'enabled': False,
        'id': 'semantic-summary-disable-auto-compaction',
        'type': 'set_auto_compaction',
    }}
    print(json.dumps({{
        'command': 'set_auto_compaction', 'id': command['id'],
        'success': True, 'type': 'response',
    }}, separators=(',', ':'), sort_keys=True), flush=True)
    command = json.loads(sys.stdin.readline())
summary = {summary_text!r}
completion_marker_gate = {(str(completion_marker_gate) if completion_marker_gate else "")!r}
hang_summary_gate = {(str(hang_summary_gate) if hang_summary_gate else "")!r}
provider_summary = summary
if {completion_marker!r} or (
    completion_marker_gate and pathlib.Path(completion_marker_gate).exists()
):
    provider_summary += '\\nCOMPACTION_SUMMARY_COMPLETE'
if command['type'] == 'prompt':
    if {hang_summary!r} and not (hang_summary_gate and pathlib.Path(hang_summary_gate).exists()):
        print(json.dumps({{
            'command': 'prompt', 'id': command['id'],
            'success': True, 'type': 'response',
        }}, separators=(',', ':'), sort_keys=True), flush=True)
        print(json.dumps({{
            'type': 'message_start',
            'message': {{'role': 'assistant', 'content': []}},
        }}, separators=(',', ':'), sort_keys=True), flush=True)
        print(json.dumps({{
            'type': 'message_update', 'usage': {{'output': 7}},
            'assistantMessageEvent': {{
                'type': 'text_delta', 'contentIndex': 0,
                'delta': '## Partial durable checkpoint',
            }},
        }}, separators=(',', ':'), sort_keys=True), flush=True)
        while True:
            time.sleep(1)
    assert os.environ['QWEN_PI_FIXED_SLOT_MODE'] == 'resume'
    user = {{
        'type': 'message', 'id': 'summary-u', 'parentId': current_parent,
        'timestamp': '2026-09-02T00:00:02.000Z',
        'message': {{
            'role': 'user',
            'content': [{{'type': 'text', 'text': command['message']}}],
        }},
    }}
    assistant = {{
        'type': 'message', 'id': 'summary-a', 'parentId': 'summary-u',
        'timestamp': '2026-09-02T00:00:03.000Z',
        'message': {{
            'role': 'assistant',
            'content': [{{'type': 'text', 'text': provider_summary}}],
            'stopReason': {assistant_stop_reason!r},
            'responseId': 'chatcmpl-fake-summary',
            'usage': {{'input': 1000, 'output': {provider_output_tokens}, 'reasoning': 0}},
        }},
    }}
    if {assistant_tool_call!r}:
        assistant['message']['content'].append({{
            'type': 'toolCall', 'id': 'forbidden',
            'name': 'read', 'arguments': {{'path': '/tmp/private'}},
        }})
    with session.open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(user, separators=(',', ':'), sort_keys=True) + '\\n')
        stream.write(json.dumps(assistant, separators=(',', ':'), sort_keys=True) + '\\n')
        stream.flush()
    token_path = pathlib.Path(os.environ['QWEN_PI_SEMANTIC_SUMMARY_TOKEN_JOURNAL'])
    partial_token_path = pathlib.Path(str(token_path) + '.partial')
    token_ids = list(range({provider_output_tokens}))
    token_digest = hashlib.sha256(b'qwen-r9700-token-ids-u32be-v1\\0')
    for token_id in token_ids:
        token_digest.update(token_id.to_bytes(4, 'big'))
    token_records = [
        {{
            'model': 'qwen3.8-27b-frozenlock', 'request_body_sha256': '0' * 64,
            'schema': 'urn:qwen-r9700:semantic-summary-token-journal:v1',
            'type': 'header',
        }},
        {{
            'events': [{{
                'content_delta': provider_summary, 'finish_reason': 'stop',
                'reasoning_delta': '', 'response_id': 'chatcmpl-fake-summary',
                'token_ids': token_ids,
            }}],
            'ordinal': 0,
            'schema': 'urn:qwen-r9700:semantic-summary-token-journal:v1',
            'type': 'batch',
        }},
        {{
            'batches': 1, 'content_bytes': len(provider_summary.encode()),
            'content_sha256': hashlib.sha256(provider_summary.encode()).hexdigest(),
            'finish_reason': 'stop', 'output_tokens': len(token_ids),
            'reasoning_bytes': 0, 'reasoning_sha256': hashlib.sha256(b'').hexdigest(),
            'response_id': 'chatcmpl-fake-summary',
            'schema': 'urn:qwen-r9700:semantic-summary-token-journal:v1',
            'token_ids_sha256': token_digest.hexdigest(), 'type': 'complete',
        }},
    ]
    descriptor = os.open(partial_token_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
        for record in token_records:
            stream.write(json.dumps(record, separators=(',', ':'), sort_keys=True) + '\\n')
        stream.flush()
        os.fsync(stream.fileno())
    os.rename(partial_token_path, token_path)
    response = {{
        'command': 'prompt', 'id': command['id'],
        'success': True, 'type': 'response',
    }}
    print(json.dumps(response, separators=(',', ':'), sort_keys=True), flush=True)
    settled = {{'type': 'agent_settled'}}
    print(json.dumps(settled, separators=(',', ':'), sort_keys=True), flush=True)
    query = json.loads(sys.stdin.readline())
    response = {{
        'command': 'get_last_assistant_text',
        'data': {{'text': provider_summary.strip() if {rpc_trims_summary!r} else provider_summary}},
        'id': query['id'],
        'success': True, 'type': 'response',
    }}
    print(json.dumps(response, separators=(',', ':'), sort_keys=True), flush=True)
elif command['type'] == 'compact':
    summary_path = pathlib.Path(os.environ['QWEN_PI_TRANSACTIONAL_COMPACTION_SUMMARY'])
    summary = summary_path.read_text()
    file_operations_path = pathlib.Path(
        os.environ['QWEN_PI_TRANSACTIONAL_COMPACTION_FILE_OPERATIONS']
    )
    file_operations = json.loads(file_operations_path.read_text())
    entry = {compaction_entry()!r}
    entry['parentId'] = current_parent
    entry['summary'] = summary
    entry['details']['summary_sha256'] = hashlib.sha256(summary.encode()).hexdigest()
    entry['details']['readFiles'] = file_operations['readFiles']
    entry['details']['modifiedFiles'] = file_operations['modifiedFiles']
    with session.open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(entry, separators=(',', ':'), sort_keys=True) + '\\n')
        stream.flush()
    hang_compaction_gate = {(str(hang_compaction_gate) if hang_compaction_gate else "")!r}
    if {hang_compaction_after_append!r} and not (
        hang_compaction_gate and pathlib.Path(hang_compaction_gate).exists()
    ):
        print(json.dumps({{
            'type': 'compaction_entry_appended', 'id': entry['id'],
        }}, separators=(',', ':'), sort_keys=True), flush=True)
        while True:
            time.sleep(1)
    response = {{
        'command': 'compact',
        'data': {{
            'estimatedTokensAfter': 100,
            'firstKeptEntryId': entry['firstKeptEntryId'],
            'summary': entry['summary'],
            'tokensBefore': entry['tokensBefore'],
        }},
        'id': command['id'], 'success': True, 'type': 'response',
    }}
    print(json.dumps(response, separators=(',', ':'), sort_keys=True), flush=True)
else:
    raise SystemExit(92)
for _line in sys.stdin:
    pass
""",
        encoding="utf-8",
    )
    path.chmod(0o755)


def prepare(tmp_path: Path, payload: bytes | None = None) -> tuple[Path, Path]:
    tmp_path.chmod(0o700)
    source = tmp_path / "source.jsonl"
    source.write_bytes(payload if payload is not None else session_payload())
    source.chmod(0o600)
    output = tmp_path / "transaction"
    output.mkdir(mode=0o700)
    (output / "session").mkdir(mode=0o700)
    payload = source.read_bytes()
    manifest = {
        "compacted_session": {
            "bytes": len(payload),
            "path": str(source),
            "sha256": hashlib.sha256(payload).hexdigest(),
        },
        "original_transcript_unchanged": True,
        "schema": "qwen-pi-tool-turn-compaction-v1",
    }
    manifest_path = output / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8"
    )
    manifest_path.chmod(0o600)
    head = {
        "branch": "main",
        "deep_evidence": {
            "all_groups_verified": True,
            "full_attention_groups": 16,
            "mamba_gdn_groups": 48,
            "sliding_window_attention_groups": 5,
            "total_groups": 69,
        },
        "generation": 7,
        "manifest_sha256": "1" * 64,
        "prefix_token_ids_sha256": "2" * 64,
        "prompt_tokens": 8258,
        "replay_boundary_tokens": 8248,
        "replay_prefix_token_ids_sha256": "3" * 64,
        "schema": "urn:qwen-r9700:authenticated-snapshot-head:v1",
        "session_id": "pi-test-toolarchive-v1",
        "store_drained": True,
    }
    head_path = output / "resume-head.json"
    head_path.write_text(
        json.dumps(head, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8"
    )
    head_path.chmod(0o400)
    return source, output


def invocation(
    source: Path,
    output: Path,
    pi: Path,
    *extra_arguments: str,
) -> list[str]:
    return [
        str(PROGRAM),
        "--session",
        str(source),
        "--output-root",
        str(output),
        "--tool-compaction-manifest",
        str(output / "manifest.json"),
        "--resume-head",
        str(output / "resume-head.json"),
        "--base-url",
        "http://127.0.0.1:8014/v1",
        "--pi-command",
        str(pi),
        "--models-source",
        str(ROOT / "integrations/pi/models.json"),
        "--timeout-seconds",
        "60",
        *extra_arguments,
    ]


def invoke(
    source: Path,
    output: Path,
    pi: Path,
    *extra_arguments: str,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        invocation(source, output, pi, *extra_arguments),
        check=False,
        capture_output=True,
        text=True,
    )


def wait_for_nonempty(path: Path, process: subprocess.Popen[str], timeout: float = 10) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.is_file() and path.stat().st_size > 0:
            return
        if process.poll() is not None:
            stderr = process.stderr.read() if process.stderr is not None else ""
            raise AssertionError(f"process exited before journal progress: {stderr}")
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for durable journal progress: {path}")


def test_token_journal_publish_window_is_reconciled_without_losing_final(
    tmp_path: Path,
) -> None:
    tmp_path.chmod(0o700)
    attempt = tmp_path / "attempt-0000.jsonl"
    attempt.write_bytes(session_payload())
    attempt.chmod(0o600)
    partial = tmp_path / "attempt-0000.tokens.jsonl.partial"
    final = tmp_path / "attempt-0000.tokens.jsonl"
    records = [
        {
            "model": "qwen3.8-27b-frozenlock",
            "request_body_sha256": "0" * 64,
            "schema": "urn:qwen-r9700:semantic-summary-token-journal:v1",
            "type": "header",
        },
        {
            "schema": "urn:qwen-r9700:semantic-summary-token-journal:v1",
            "type": "complete",
        },
    ]
    partial.write_bytes(
        b"".join(
            json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
            for record in records
        )
    )
    partial.chmod(0o400)
    os.link(partial, final)
    assert final.stat().st_nlink == 2

    namespace = runpy.run_path(str(PROGRAM))
    assert namespace["journal_attempts"](tmp_path, "semantic summary") == [0]
    assert not partial.exists()
    assert final.stat().st_nlink == 1


def test_node_payload_publish_window_is_reconciled_without_losing_final(
    tmp_path: Path,
) -> None:
    tmp_path.chmod(0o700)
    final = tmp_path / "payload-template.json"
    temporary = tmp_path / "payload-template.json.publish-crash.tmp"
    payload = b'{"schema":"test"}\n'
    temporary.write_bytes(payload)
    temporary.chmod(0o400)
    os.link(temporary, final)
    assert final.stat().st_nlink == 2

    namespace = runpy.run_path(str(PROGRAM))
    namespace["reconcile_linked_publication"](final)
    assert final.read_bytes() == payload
    assert final.stat().st_nlink == 1
    assert not temporary.exists()


def test_summary_settlement_binds_provider_bytes_and_complete_journal(tmp_path: Path) -> None:
    tmp_path.chmod(0o700)
    attempt_path = tmp_path / "attempt-0000.jsonl"
    attempt_path.write_bytes(b'{"type":"session"}\n')
    attempt_path.chmod(0o600)
    token_path = tmp_path / "attempt-0000.tokens.jsonl"
    token_payload = b'{"type":"complete"}\n'
    token_path.write_bytes(token_payload)
    token_path.chmod(0o400)
    namespace = runpy.run_path(str(PROGRAM))
    summary = b"### Goal\nPreserve the exact state."
    evidence = {
        "bytes": len(token_payload),
        "output_tokens": 600,
        "path": str(token_path),
        "sha256": hashlib.sha256(token_payload).hexdigest(),
    }

    record = namespace["publish_summary_settlement"](evidence, summary)
    path = Path(record["path"])
    assert path == tmp_path / "attempt-0000.settled.json"
    assert stat.S_IMODE(path.stat().st_mode) == 0o400
    settled = json.loads(path.read_text())
    assert settled["provider_request_settled"] is True
    assert settled["summary"]["sha256"] == hashlib.sha256(summary).hexdigest()
    assert settled["token_journal"]["sha256"] == hashlib.sha256(token_payload).hexdigest()
    assert namespace["journal_attempts"](tmp_path, "semantic summary") == [0]

    with pytest.raises(namespace["SemanticCompactionError"], match="cannot produce"):
        namespace["publish_summary_settlement"](evidence, b" changed")

    missing_root = tmp_path / "missing-token-journal"
    missing_root.mkdir(mode=0o700)
    missing_attempt = missing_root / "attempt-0000.jsonl"
    missing_attempt.write_bytes(b'{"type":"session"}\n')
    missing_attempt.chmod(0o600)
    missing_settlement = missing_root / "attempt-0000.settled.json"
    missing_settlement.write_text("{}\n")
    missing_settlement.chmod(0o400)
    with pytest.raises(
        namespace["SemanticCompactionError"],
        match="settlement evidence without a sealed token journal",
    ):
        namespace["journal_attempts"](missing_root, "semantic summary")


def test_successor_template_recovers_compaction_prefix_after_payload_export_rpc() -> None:
    source = session_payload()
    compaction = (
        json.dumps(compaction_entry(), separators=(",", ":"), sort_keys=True).encode() + b"\n"
    )
    export_records = successor_export_records("compact1")
    mutated = (
        source
        + compaction
        + b"".join(
            json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
            for record in export_records
        )
    )
    namespace = runpy.run_path(str(PROGRAM))
    recovered = namespace["authenticated_semantic_tail_prefix"](source, mutated)
    assert recovered == source + compaction
    entry, _ = namespace["authenticate_semantic_tail"](source, recovered)
    assert entry == compaction_entry()


def write_sealed_summary_evidence(source: Path, semantic: Path, summary: bytes) -> None:
    namespace = runpy.run_path(str(PROGRAM))
    suffix = namespace["format_history_recovery"](semantic / "qwen-compacted-history-query")
    assert summary.endswith(suffix)
    provider_summary_bytes = summary[: -len(suffix)]
    metadata_reserve = len(suffix)
    provider_target = 3000 - metadata_reserve
    prompt = (ROOT / "integrations/pi/qwen-loss-sensitive-compact-prompt.md").read_text(
        encoding="utf-8"
    ).rstrip() + namespace["SUMMARY_TRANSPORT_CONSTRAINTS"].format(
        max_tokens=8000 - metadata_reserve,
        target_high=(provider_target * 7 + 5) // 6,
        target_low=provider_target * 5 // 6,
        target_tokens=provider_target,
    )
    source_records = [json.loads(line) for line in source.read_bytes().splitlines()]
    user = {
        "type": "message",
        "id": "summary-u",
        "parentId": source_records[-1]["id"],
        "timestamp": "2026-09-02T00:00:06.000Z",
        "message": {"role": "user", "content": [{"type": "text", "text": prompt}]},
    }
    assistant = {
        "type": "message",
        "id": "summary-a",
        "parentId": "summary-u",
        "timestamp": "2026-09-02T00:00:07.000Z",
        "message": {
            "role": "assistant",
            "content": [
                {
                    "type": "text",
                    "text": provider_summary_bytes.decode() + "\nCOMPACTION_SUMMARY_COMPLETE",
                }
            ],
            "responseId": "chatcmpl-sealed-summary",
            "stopReason": "stop",
            "usage": {"input": 1000, "output": 600, "reasoning": 0},
        },
    }
    summary_attempts = semantic / "summary-attempts"
    summary_attempts.mkdir(mode=0o700)
    attempt = summary_attempts / "attempt-0000.jsonl"
    attempt.write_bytes(
        source.read_bytes()
        + json.dumps(user, separators=(",", ":"), sort_keys=True).encode()
        + b"\n"
        + json.dumps(assistant, separators=(",", ":"), sort_keys=True).encode()
        + b"\n"
    )
    attempt.chmod(0o600)
    provider_summary = provider_summary_bytes.decode() + "\nCOMPACTION_SUMMARY_COMPLETE"
    token_ids = list(range(600))
    token_digest = hashlib.sha256(b"qwen-r9700-token-ids-u32be-v1\0")
    for token_id in token_ids:
        token_digest.update(token_id.to_bytes(4, "big"))
    token_records = [
        {
            "model": "qwen3.8-27b-frozenlock",
            "request_body_sha256": "0" * 64,
            "schema": "urn:qwen-r9700:semantic-summary-token-journal:v1",
            "type": "header",
        },
        {
            "events": [
                {
                    "content_delta": provider_summary,
                    "finish_reason": "stop",
                    "reasoning_delta": "",
                    "response_id": "chatcmpl-sealed-summary",
                    "token_ids": token_ids,
                }
            ],
            "ordinal": 0,
            "schema": "urn:qwen-r9700:semantic-summary-token-journal:v1",
            "type": "batch",
        },
        {
            "batches": 1,
            "content_bytes": len(provider_summary.encode()),
            "content_sha256": hashlib.sha256(provider_summary.encode()).hexdigest(),
            "finish_reason": "stop",
            "output_tokens": len(token_ids),
            "reasoning_bytes": 0,
            "reasoning_sha256": hashlib.sha256(b"").hexdigest(),
            "response_id": "chatcmpl-sealed-summary",
            "schema": "urn:qwen-r9700:semantic-summary-token-journal:v1",
            "token_ids_sha256": token_digest.hexdigest(),
            "type": "complete",
        },
    ]
    token_path = summary_attempts / "attempt-0000.tokens.jsonl"
    token_path.write_bytes(
        b"".join(
            json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
            for record in token_records
        )
    )
    token_path.chmod(0o400)
    (semantic / "summary.txt").write_bytes(summary)
    (semantic / "summary.txt").chmod(0o400)


def test_semantic_compaction_seals_one_pi_entry_and_is_idempotent(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, summary_prefix="\n\n", rpc_trims_summary=True)

    first = invoke(source, output, pi)
    assert first.returncode == 0, first.stderr
    result = json.loads(first.stdout)
    final = Path(result["session"])
    manifest_path = Path(result["manifest"])
    manifest_before = manifest_path.read_bytes()
    final_before = final.read_bytes()
    assert final_before.startswith(source.read_bytes())
    records = [json.loads(line) for line in final_before.splitlines()]
    assert records[-1] == compaction_entry(output)
    assert counter.read_text() == "2"
    manifest = json.loads(manifest_before)
    assert manifest["schema"] == "qwen-pi-transactional-chat-compaction-v1"
    assert manifest["compaction_entry"]["summary_sha256"]
    assert manifest["summary_generation"]["strategy"] == "snapshot-prefix-continuation"
    assert manifest["history_recovery"]["source_path"] == str(source)
    assert (
        manifest["history_recovery"]["source_sha256"]
        == hashlib.sha256(source.read_bytes()).hexdigest()
    )
    assert (
        manifest["history_recovery"]["suffix_sha256"]
        == hashlib.sha256(history_recovery_suffix(output)).hexdigest()
    )
    history_program = output / "semantic-compaction/qwen-compacted-history-query"
    source_history_program = ROOT / "scripts/qwen-compacted-history-query"
    assert manifest["history_recovery"]["query_program"] == {
        "bytes": history_program.stat().st_size,
        "path": str(history_program),
        "sha256": hashlib.sha256(history_program.read_bytes()).hexdigest(),
    }
    assert history_program.read_bytes() == source_history_program.read_bytes()
    assert manifest["history_recovery"]["sources"] == [
        {
            "bytes": source.stat().st_size,
            "path": str(source),
            "sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
        }
    ]
    history_result = subprocess.run(
        [str(history_program), "--query", "Inspect it."],
        check=False,
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "QWEN_PI_SEMANTIC_HISTORY_MANIFEST": str(manifest_path),
            "QWEN_PI_SEMANTIC_HISTORY_MANIFEST_SHA256": hashlib.sha256(manifest_before).hexdigest(),
        },
    )
    assert history_result.returncode == 0, history_result.stderr
    assert json.loads(history_result.stdout)["matches"][0]["source_index"] == 0
    assert (
        b"COMPACTION_SUMMARY_COMPLETE"
        not in (output / "semantic-compaction/summary.txt").read_bytes()
    )
    plan = json.loads((output / "semantic-compaction/plan-v7.json").read_text())
    models = json.loads((output / "semantic-compaction/agent/models.json").read_text())
    target = models["providers"]["qwen-r9700"]["models"][0]
    compaction_prompt = ROOT / "integrations/pi/qwen-loss-sensitive-compact-prompt.md"
    compaction_prompt_payload = compaction_prompt.read_bytes()
    assert plan["compaction_prompt"] == {
        "basis": (
            "Pi cumulative checkpoint structure plus the user-specified loss-sensitive "
            "engineering-state contract"
        ),
        "bytes": len(compaction_prompt_payload),
        "path": str(compaction_prompt),
        "sha256": hashlib.sha256(compaction_prompt_payload).hexdigest(),
    }
    assert plan["schema"] == "urn:qwen-r9700:pi-semantic-compaction-plan:v7"
    assert plan["history_recovery"] == {
        "query_program": manifest["history_recovery"]["query_program"],
        "sources": manifest["history_recovery"]["sources"],
        "suffix_sha256": manifest["history_recovery"]["suffix_sha256"],
    }
    assert plan["reasoning"] == {
        "compaction_effort": "low",
        "prompt_thinking": "xhigh",
        "prompt_thinking_source": "live62-default",
        "thinking_token_budget": 2048,
    }
    assert plan["summary_max_tokens"] == 8000
    recovery_bytes = len(history_recovery_suffix(output))
    provider_target = 3000 - recovery_bytes
    assert plan["summary_metadata_token_reserve"] == recovery_bytes
    assert plan["summary_provider_max_tokens"] == 8000 - recovery_bytes
    assert plan["summary_provider_target_tokens"] == provider_target
    assert (
        plan["summary_provider_max_tokens"] + plan["summary_metadata_token_reserve"]
        == plan["summary_max_tokens"]
    )
    assert plan["summary_target_range"] == [
        provider_target * 5 // 6,
        (provider_target * 7 + 5) // 6,
    ]
    assert plan["summary_target_tokens"] == 3000
    assert plan["summary_timeout_seconds"] == 420
    assert target["maxTokens"] == plan["summary_provider_max_tokens"]
    assert target["samplingParams"] == {"temperature": 0, "top_k": 1, "top_p": 1}
    assert stat.S_IMODE(final.stat().st_mode) == 0o600
    assert stat.S_IMODE(manifest_path.stat().st_mode) == 0o600

    second = invoke(source, output, pi)
    assert second.returncode == 0, second.stderr
    assert counter.read_text() == "2"
    assert manifest_path.read_bytes() == manifest_before
    assert final.read_bytes() == final_before


def test_semantic_compaction_rejects_model_preamble_before_goal(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, summary_prefix='"`\nLet me write this densely.\n')

    result = invoke(source, output, pi)

    assert result.returncode == 1
    assert "content before its required Goal heading" in result.stderr
    assert not (output / "semantic-compaction/summary.txt").exists()
    assert not (output / "semantic-compaction/manifest.json").exists()


def test_repeated_compaction_inherits_every_authenticated_history_source(
    tmp_path: Path,
) -> None:
    tmp_path.chmod(0o700)
    namespace = runpy.run_path(str(PROGRAM))
    current_payload = session_payload()
    current = tmp_path / "current-clone.jsonl"
    current.write_bytes(current_payload)
    current.chmod(0o600)
    previous_active = tmp_path / "previous-active.jsonl"
    previous_active.write_bytes(current_payload)
    previous_active.chmod(0o600)
    oldest_payload = b'{"type":"message","id":"old-negative-result"}\n'
    oldest = tmp_path / "oldest.jsonl"
    oldest.write_bytes(oldest_payload)
    oldest.chmod(0o600)
    oldest_record = {
        "bytes": len(oldest_payload),
        "path": str(oldest),
        "sha256": hashlib.sha256(oldest_payload).hexdigest(),
    }
    previous_manifest = {
        "compacted_session": {
            "bytes": len(current_payload),
            "path": str(previous_active),
            "sha256": hashlib.sha256(current_payload).hexdigest(),
        },
        "history_recovery": {
            "source_bytes": oldest_record["bytes"],
            "source_path": oldest_record["path"],
            "source_sha256": oldest_record["sha256"],
            "sources": [oldest_record],
        },
        "schema": "qwen-pi-transactional-chat-compaction-v1",
        "source": {**oldest_record, "id": "01940001-0000-7000-8000-000000000001"},
    }
    previous_payload = (
        json.dumps(previous_manifest, separators=(",", ":"), sort_keys=True).encode() + b"\n"
    )
    previous_manifest_path = tmp_path / "previous-manifest.json"
    previous_manifest_path.write_bytes(previous_payload)
    previous_manifest_path.chmod(0o600)
    tool_manifest = {
        "clone_of": {
            "manifest_path": str(previous_manifest_path),
            "manifest_sha256": hashlib.sha256(previous_payload).hexdigest(),
            "session_bytes": len(current_payload),
            "session_path": str(previous_active),
            "session_sha256": hashlib.sha256(current_payload).hexdigest(),
        }
    }

    sources = namespace["inherited_history_sources"](tool_manifest, current, current_payload)

    assert sources == [
        {
            "bytes": len(current_payload),
            "path": str(current),
            "sha256": hashlib.sha256(current_payload).hexdigest(),
        },
        oldest_record,
    ]


def test_interrupted_tool_turn_gets_deterministic_summary_only_bridge(tmp_path: Path) -> None:
    records = [json.loads(line) for line in session_payload().splitlines()]
    records[-1]["message"]["content"].append(
        {
            "arguments": {"path": "/repo/evidence.txt"},
            "id": "read-1",
            "name": "read",
            "type": "toolCall",
        }
    )
    records[-1]["message"]["stopReason"] = "toolUse"
    records.append(
        {
            "id": "tool-result",
            "message": {
                "content": [{"text": "evidence", "type": "text"}],
                "isError": False,
                "role": "toolResult",
                "toolCallId": "read-1",
                "toolName": "read",
            },
            "parentId": "a1",
            "timestamp": "2026-09-02T00:00:02.000Z",
            "type": "message",
        }
    )
    payload = b"".join(
        json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
        for record in records
    )
    source, output = prepare(tmp_path, payload)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter)

    result = invoke(source, output, pi)
    assert result.returncode == 0, result.stderr
    summary_attempt = output / "semantic-compaction/summary-attempts/attempt-0000.jsonl"
    attempt_records = [json.loads(line) for line in summary_attempt.read_text().splitlines()]
    bridge = attempt_records[len(records)]
    assert bridge["parentId"] == "tool-result"
    assert bridge["message"]["role"] == "assistant"
    assert bridge["message"]["stopReason"] == "stop"
    assert bridge["message"]["usage"]["totalTokens"] == 0
    assert "No result beyond" in bridge["message"]["content"][0]["text"]
    assert attempt_records[len(records) + 1]["parentId"] == bridge["id"]
    final = Path(json.loads(result.stdout)["session"])
    final_records = [json.loads(line) for line in final.read_text().splitlines()]
    assert len(final_records) == len(records) + 1
    assert final_records[-1]["type"] == "compaction"
    assert final_records[-1]["parentId"] == "tool-result"
    assert all(record.get("id") != bridge["id"] for record in final_records)


def test_loss_sensitive_prompt_preserves_decision_state_not_conversation_gist() -> None:
    prompt = (ROOT / "integrations/pi/qwen-loss-sensitive-compact-prompt.md").read_text()
    for exact_heading in (
        "### Current Authoritative State",
        "### Constraints & Invariants",
        "### Measurements & Evidence",
        "### Rejected / Failed Approaches",
        "### Unresolved Questions & Hypotheses",
        "### Critical Context",
        "## Final Integrity Check",
    ):
        assert prompt.count(exact_heading) == 1
    for contract in (
        "Never turn an estimate, hypothesis, plan, or unverified claim into an established fact.",
        "Preserve negative knowledge.",
        "Do not silently resolve conflicting evidence.",
        "Do not progressively erase old information",
        "Do not invent next steps, resolutions, results, or rationale",
        "Do not reproduce mechanically tracked file-operation lists",
        "Which older states have been superseded.",
    ):
        assert contract in prompt


def test_file_operations_are_derived_from_active_ancestry_not_the_summary_model() -> None:
    namespace = runpy.run_path(str(PROGRAM))
    records = [
        {"type": "session", "id": "session", "version": 3},
        {
            "type": "message",
            "id": "assistant-read",
            "parentId": None,
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "read-1",
                        "name": "read",
                        "arguments": {"path": "/repo/read-only.py"},
                    }
                ],
            },
        },
        {
            "type": "message",
            "id": "assistant-edit",
            "parentId": "assistant-read",
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "edit-1",
                        "name": "edit",
                        "arguments": {"path": "/repo/changed.py"},
                    },
                    {
                        "type": "toolCall",
                        "id": "read-2",
                        "name": "read",
                        "arguments": {"path": "/repo/changed.py"},
                    },
                ],
            },
        },
        {
            "type": "message",
            "id": "inactive-write",
            "parentId": "assistant-read",
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "write-inactive",
                        "name": "write",
                        "arguments": {"path": "/repo/inactive.py"},
                    }
                ],
            },
        },
        {
            "type": "compaction",
            "id": "compact",
            "parentId": "assistant-edit",
            "summary": "checkpoint",
            "details": {
                "readFiles": ["/repo/prior-read.py"],
                "modifiedFiles": ["/repo/prior-write.py"],
            },
        },
    ]
    read_files, modified_files = namespace["deterministic_file_operation_state"](records)
    observed = namespace["format_file_operations"](read_files, modified_files).decode()
    assert observed == (
        "\n\n<read-files>\n"
        "/repo/prior-read.py\n"
        "/repo/read-only.py\n"
        "</read-files>\n\n"
        "<modified-files>\n"
        "/repo/changed.py\n"
        "/repo/prior-write.py\n"
        "</modified-files>"
    )
    assert "/repo/inactive.py" not in observed


def test_final_token_ceiling_reserves_deterministic_file_metadata(tmp_path: Path) -> None:
    records = [json.loads(line) for line in session_payload().splitlines()]
    records.insert(
        -1,
        {
            "type": "message",
            "id": "tool-files",
            "parentId": "u1",
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "read-file",
                        "name": "read",
                        "arguments": {"path": "/repo/decision-evidence.txt"},
                    },
                    {
                        "type": "toolCall",
                        "id": "write-file",
                        "name": "write",
                        "arguments": {"path": "/repo/current-baseline.json"},
                    },
                ],
            },
        },
    )
    records[-1]["parentId"] = "tool-files"
    payload = b"".join(
        json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
        for record in records
    )
    source, output = prepare(tmp_path, payload)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, provider_output_tokens=7000)

    result = invoke(source, output, pi)
    assert result.returncode == 0, result.stderr
    plan = json.loads((output / "semantic-compaction/plan-v7.json").read_text())
    suffix = (
        "\n\n<read-files>\n/repo/decision-evidence.txt\n</read-files>"
        "\n\n<modified-files>\n/repo/current-baseline.json\n</modified-files>"
    )
    deterministic_bytes = len(history_recovery_suffix(output)) + len(suffix.encode())
    assert plan["summary_metadata_token_reserve"] == deterministic_bytes
    assert plan["summary_provider_max_tokens"] == 8000 - deterministic_bytes
    assert (
        plan["summary_provider_max_tokens"] + plan["summary_metadata_token_reserve"]
        == plan["summary_max_tokens"]
    )
    models = json.loads((output / "semantic-compaction/agent/models.json").read_text())
    assert (
        models["providers"]["qwen-r9700"]["models"][0]["maxTokens"]
        == plan["summary_provider_max_tokens"]
    )
    summary = (output / "semantic-compaction/summary.txt").read_text()
    assert summary.endswith(suffix)
    compacted_session = next((output / "semantic-compaction/session").iterdir())
    compacted_records = [json.loads(line) for line in compacted_session.read_text().splitlines()]
    compacted = next(record for record in compacted_records if record.get("type") == "compaction")
    assert compacted["details"]["readFiles"] == ["/repo/decision-evidence.txt"]
    assert compacted["details"]["modifiedFiles"] == ["/repo/current-baseline.json"]


def test_recovered_attempt_cannot_consume_metadata_reserve(tmp_path: Path) -> None:
    records = [json.loads(line) for line in session_payload().splitlines()]
    records.insert(
        -1,
        {
            "type": "message",
            "id": "tool-files",
            "parentId": "u1",
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "read-file",
                        "name": "read",
                        "arguments": {"path": "/repo/evidence.txt"},
                    }
                ],
            },
        },
    )
    records[-1]["parentId"] = "tool-files"
    payload = b"".join(
        json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
        for record in records
    )
    source, output = prepare(tmp_path, payload)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, provider_output_tokens=7999)

    result = invoke(source, output, pi)
    assert result.returncode == 1
    assert "provider usage exceeds or omits its sealed token ceiling" in result.stderr
    assert not (output / "semantic-compaction/summary.txt").exists()


def test_restart_after_pi_append_seals_without_repeating_model_work(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    semantic = output / "semantic-compaction"
    semantic.mkdir(mode=0o700)
    summary = str(compaction_entry(output)["summary"]).encode()
    write_sealed_summary_evidence(source, semantic, summary)
    namespace = runpy.run_path(str(PROGRAM), run_name="semantic_compaction_restart")
    token_path = semantic / "summary-attempts/attempt-0000.tokens.jsonl"
    token_payload = token_path.read_bytes()
    token_terminal = json.loads(token_payload.splitlines()[-1])
    namespace["publish_summary_settlement"](
        {
            "bytes": len(token_payload),
            "output_tokens": token_terminal["output_tokens"],
            "path": str(token_path),
            "sha256": hashlib.sha256(token_payload).hexdigest(),
        },
        summary[: -len(history_recovery_suffix(output))],
    )
    attempts = semantic / "compaction-attempts"
    attempts.mkdir(mode=0o700)
    work = attempts / "attempt-0000.jsonl"
    work.write_bytes(
        source.read_bytes()
        + json.dumps(compaction_entry(output), separators=(",", ":"), sort_keys=True).encode()
        + b"\n"
        + b"".join(
            json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
            for record in successor_export_records("compact1")
        )
    )
    work.chmod(0o600)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, fail=True)

    result = invoke(source, output, pi)
    assert result.returncode == 0, result.stderr
    assert not counter.exists()
    manifest = json.loads((semantic / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["compaction_entry"]["id"] == "compact1"


def test_uncommitted_sealed_summary_requires_exact_provider_evidence(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    semantic = output / "semantic-compaction"
    semantic.mkdir(mode=0o700)
    summary = str(compaction_entry(output)["summary"]).encode()
    write_sealed_summary_evidence(source, semantic, summary)
    summary_path = semantic / "summary.txt"
    summary_path.chmod(0o600)
    summary_path.write_text("owner-modified but mode-correct summary", encoding="utf-8")
    summary_path.chmod(0o400)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, fail=True)

    result = invoke(source, output, pi)
    assert result.returncode == 1
    assert "differs from its provider and file-operation evidence" in result.stderr
    assert not counter.exists()
    assert not (semantic / "manifest.json").exists()


def test_failed_pi_attempt_is_preserved_and_a_retry_can_succeed(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    allow = tmp_path / "allow-success"
    write_fake_pi(pi, counter, failure_gate=allow)

    failed = invoke(source, output, pi)
    assert failed.returncode == 1
    attempts = output / "semantic-compaction/summary-attempts"
    first_stderr = attempts / "attempt-0000.stderr.log"
    assert first_stderr.is_file()
    assert stat.S_IMODE(first_stderr.stat().st_mode) == 0o600
    assert not (attempts / "attempt-0000.rpc.jsonl").exists()
    partial = attempts / "attempt-0000.rpc.partial.jsonl"
    assert partial.is_file()
    assert partial.read_bytes() == b""
    assert stat.S_IMODE(partial.stat().st_mode) == 0o400
    allow.write_text("continue\n", encoding="utf-8")

    retried = invoke(source, output, pi)
    assert retried.returncode == 0, retried.stderr
    assert counter.read_text() == "3"
    assert (attempts / "attempt-0001.stderr.log").is_file()
    assert stat.S_IMODE((attempts / "attempt-0001.rpc.jsonl").stat().st_mode) == 0o400


def test_invalid_or_multiple_semantic_tail_fails_closed(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    semantic = output / "semantic-compaction"
    semantic.mkdir(mode=0o700)
    summary = str(compaction_entry(output)["summary"]).encode()
    write_sealed_summary_evidence(source, semantic, summary)
    attempts = semantic / "compaction-attempts"
    attempts.mkdir(mode=0o700)
    work = attempts / "attempt-0000.jsonl"
    entry = compaction_entry(output)
    entry["parentId"] = "wrong-parent"
    work.write_bytes(
        source.read_bytes()
        + json.dumps(entry, separators=(",", ":"), sort_keys=True).encode()
        + b"\n"
    )
    work.chmod(0o600)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, fail=True)

    result = invoke(source, output, pi)
    assert result.returncode == 1
    assert "invalid contract" in result.stderr
    assert not (semantic / "manifest.json").exists()
    assert not counter.exists()


def test_source_mutation_after_seal_is_rejected(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter)
    assert invoke(source, output, pi).returncode == 0
    with source.open("ab") as stream:
        stream.write(b'{"type":"message","id":"changed"}\n')
        stream.flush()
        os.fsync(stream.fileno())

    rejected = invoke(source, output, pi)
    assert rejected.returncode == 1
    assert "does not bind the source" in rejected.stderr or "differs" in rejected.stderr
    assert counter.read_text() == "2"


def test_torn_summary_attempt_is_preserved_and_recomputed(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    semantic = output / "semantic-compaction"
    semantic.mkdir(mode=0o700)
    attempts = semantic / "summary-attempts"
    attempts.mkdir(mode=0o700)
    torn = attempts / "attempt-0000.jsonl"
    torn.write_bytes(source.read_bytes() + b'{"type":"message"')
    torn.chmod(0o600)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter)

    result = invoke(source, output, pi)
    assert result.returncode == 0, result.stderr
    assert counter.read_text() == "2"
    assert torn.read_bytes().endswith(b'{"type":"message"')
    assert (attempts / "attempt-0001.rpc.jsonl").is_file()


def test_torn_local_compaction_is_preserved_and_retried(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    semantic = output / "semantic-compaction"
    semantic.mkdir(mode=0o700)
    summary = str(compaction_entry(output)["summary"]).encode()
    write_sealed_summary_evidence(source, semantic, summary)
    attempts = semantic / "compaction-attempts"
    attempts.mkdir(mode=0o700)
    torn = attempts / "attempt-0000.jsonl"
    torn.write_bytes(source.read_bytes() + b'{"type":"compaction"')
    torn.chmod(0o600)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter)

    result = invoke(source, output, pi)
    assert result.returncode == 0, result.stderr
    assert counter.read_text() == "1"
    assert torn.read_bytes().endswith(b'{"type":"compaction"')
    assert (attempts / "attempt-0001.rpc.jsonl").is_file()


def test_summary_tool_call_is_rejected_before_local_compaction(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, assistant_tool_call=True)

    result = invoke(source, output, pi)
    assert result.returncode == 1
    assert "forbidden part" in result.stderr


def test_length_stopped_summary_is_rejected(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, assistant_stop_reason="length")

    result = invoke(source, output, pi)
    assert result.returncode == 1
    assert "differs or was truncated" in result.stderr
    assert not (output / "semantic-compaction/summary.txt").exists()
    assert not (output / "semantic-compaction/manifest.json").exists()


def test_missing_completion_marker_is_preserved_and_retryable(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    completion_gate = tmp_path / "allow-completion"
    write_fake_pi(
        pi,
        counter,
        completion_marker=False,
        completion_marker_gate=completion_gate,
    )

    incomplete = invoke(source, output, pi)
    assert incomplete.returncode == 1
    assert "differs or was truncated" in incomplete.stderr
    attempts = output / "semantic-compaction/summary-attempts"
    assert (attempts / "attempt-0000.jsonl").is_file()
    assert (attempts / "attempt-0000.rpc.partial.jsonl").is_file()
    assert not (attempts / "attempt-0000.rpc.jsonl").exists()
    assert not (output / "semantic-compaction/summary.txt").exists()

    completion_gate.touch()
    retried = invoke(source, output, pi)
    assert retried.returncode == 0, retried.stderr
    assert (attempts / "attempt-0001.jsonl").is_file()
    assert counter.read_text() == "3"


def test_target_can_use_the_full_supported_500_token_floor(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    provider_ceiling = 500 - len(history_recovery_suffix(output))
    write_fake_pi(pi, counter, provider_output_tokens=provider_ceiling)

    result = invoke(
        source,
        output,
        pi,
        "--summary-target-tokens",
        "500",
        "--summary-max-tokens",
        "500",
    )
    assert result.returncode == 0, result.stderr
    plan = json.loads((output / "semantic-compaction/plan-v7.json").read_text())
    assert plan["summary_target_tokens"] == 500
    provider_target = 500 - len(history_recovery_suffix(output))
    assert plan["summary_provider_target_tokens"] == provider_target
    assert plan["summary_target_range"] == [
        provider_target * 5 // 6,
        min(500 - len(history_recovery_suffix(output)), (provider_target * 7 + 5) // 6),
    ]
    assert plan["summary_max_tokens"] == 500


def test_provider_usage_above_the_hard_ceiling_is_rejected(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    provider_ceiling = 500 - len(history_recovery_suffix(output))
    write_fake_pi(pi, counter, provider_output_tokens=provider_ceiling + 1)

    result = invoke(
        source,
        output,
        pi,
        "--summary-target-tokens",
        "500",
        "--summary-max-tokens",
        "500",
    )
    assert result.returncode == 1
    assert "provider usage exceeds or omits its sealed token ceiling" in result.stderr
    assert not (output / "semantic-compaction/summary.txt").exists()


def test_summary_wall_clock_deadline_terminates_the_provider_attempt(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter, hang_summary=True)

    started = time.monotonic()
    result = invoke(source, output, pi, "--summary-timeout-seconds", "10")
    elapsed = time.monotonic() - started
    assert result.returncode == 1
    assert "exceeded its wall-clock deadline" in result.stderr
    assert 9 <= elapsed < 16
    assert not (output / "semantic-compaction/summary.txt").exists()
    assert not (output / "semantic-compaction/manifest.json").exists()
    assert counter.read_text() == "1"
    assert not (output / "semantic-compaction/manifest.json").exists()
    attempts = output / "semantic-compaction/summary-attempts"
    partial = attempts / "attempt-0000.rpc.partial.jsonl"
    assert partial.is_file()
    assert stat.S_IMODE(partial.stat().st_mode) == 0o400
    events = [json.loads(line) for line in partial.read_text(encoding="utf-8").splitlines()]
    assert events[-1]["assistantMessageEvent"] == {
        "contentIndex": 0,
        "delta": "## Partial durable checkpoint",
        "type": "text_delta",
    }


def test_sigkill_during_summary_preserves_stream_and_restart_uses_new_attempt(
    tmp_path: Path,
) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    release = tmp_path / "release-summary"
    write_fake_pi(pi, counter, hang_summary=True, hang_summary_gate=release)
    process = subprocess.Popen(
        invocation(source, output, pi, "--summary-timeout-seconds", "60"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    attempts = output / "semantic-compaction/summary-attempts"
    partial = attempts / "attempt-0000.rpc.partial.jsonl"
    wait_for_nonempty(partial, process)
    os.killpg(process.pid, signal.SIGKILL)
    process.communicate(timeout=10)
    assert process.returncode == -signal.SIGKILL
    assert partial.is_file()
    assert not (attempts / "attempt-0000.rpc.jsonl").exists()
    assert not (output / "semantic-compaction/summary.txt").exists()
    assert not (output / "semantic-compaction/manifest.json").exists()

    release.touch()
    restarted = invoke(source, output, pi, "--summary-timeout-seconds", "60")
    assert restarted.returncode == 0, restarted.stderr
    assert counter.read_text() == "3"
    assert (attempts / "attempt-0001.rpc.jsonl").is_file()
    assert (output / "semantic-compaction/manifest.json").is_file()


def test_sigkill_after_compaction_append_recovers_without_repeating_model_work(
    tmp_path: Path,
) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    release = tmp_path / "release-compaction"
    write_fake_pi(
        pi,
        counter,
        hang_compaction_after_append=True,
        hang_compaction_gate=release,
    )
    process = subprocess.Popen(
        invocation(source, output, pi),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    attempts = output / "semantic-compaction/compaction-attempts"
    partial = attempts / "attempt-0000.rpc.partial.jsonl"
    wait_for_nonempty(partial, process)
    os.killpg(process.pid, signal.SIGKILL)
    process.communicate(timeout=10)
    assert process.returncode == -signal.SIGKILL
    assert partial.is_file()
    assert not (attempts / "attempt-0000.rpc.jsonl").exists()
    assert not (output / "semantic-compaction/manifest.json").exists()
    assert counter.read_text() == "2"

    release.touch()
    restarted = invoke(source, output, pi)
    assert restarted.returncode == 0, restarted.stderr
    assert counter.read_text() == "2"
    assert not (attempts / "attempt-0001.jsonl").exists()
    assert (output / "semantic-compaction/manifest.json").is_file()


def test_committed_summary_tamper_is_rejected_without_model_work(tmp_path: Path) -> None:
    source, output = prepare(tmp_path)
    pi = tmp_path / "fake-pi"
    counter = tmp_path / "counter"
    write_fake_pi(pi, counter)
    assert invoke(source, output, pi).returncode == 0
    summary = output / "semantic-compaction/summary.txt"
    summary.chmod(0o600)
    summary.write_text("tampered summary", encoding="utf-8")
    summary.chmod(0o400)

    rejected = invoke(source, output, pi)
    assert rejected.returncode == 1
    assert "differs from its manifest" in rejected.stderr
    assert counter.read_text() == "2"


def test_installed_pi_applies_sealed_summary_without_provider_request(tmp_path: Path) -> None:
    pi = Path("/home/example/.local/bin/pi")
    if not pi.is_file():
        pytest.skip("installed Pi is unavailable")
    records = [json.loads(line) for line in session_payload().splitlines()]
    records[1]["message"]["content"][0]["text"] = "old-context " * 30_000
    records.extend(
        [
            {
                "type": "message",
                "id": "u2",
                "parentId": "a1",
                "timestamp": "2026-09-02T00:00:02.000Z",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "middle-context " * 30_000}],
                },
            },
            {
                "type": "message",
                "id": "a2",
                "parentId": "u2",
                "timestamp": "2026-09-02T00:00:03.000Z",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "Recent response."}],
                    "provider": "qwen-r9700",
                    "model": "qwen3.8-27b-frozenlock",
                    "usage": {"input": 30_000, "output": 20},
                    "stopReason": "stop",
                },
            },
            {
                "type": "message",
                "id": "u3",
                "parentId": "a2",
                "timestamp": "2026-09-02T00:00:04.000Z",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "Keep this recent request."}],
                },
            },
            {
                "type": "message",
                "id": "a3",
                "parentId": "u3",
                "timestamp": "2026-09-02T00:00:05.000Z",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "Most recent response."}],
                    "provider": "qwen-r9700",
                    "model": "qwen3.8-27b-frozenlock",
                    "usage": {"input": 60_000, "output": 20},
                    "stopReason": "stop",
                },
            },
        ]
    )
    large_payload = b"".join(
        json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
        for record in records
    )
    source, output = prepare(tmp_path, large_payload)
    semantic = output / "semantic-compaction"
    semantic.mkdir(mode=0o700)
    summary = str(compaction_entry(output)["summary"]).encode()
    write_sealed_summary_evidence(source, semantic, summary)

    result = invoke(source, output, pi)
    assert result.returncode == 0, result.stderr
    manifest = json.loads((semantic / "manifest.json").read_text(encoding="utf-8"))
    final = Path(manifest["compacted_session"]["path"])
    records = [json.loads(line) for line in final.read_text(encoding="utf-8").splitlines()]
    assert records[-1]["type"] == "compaction"
    assert records[-1]["summary"].encode() == summary
    assert records[-1]["fromHook"] is True


def test_installed_pi_recompacts_previous_checkpoint_after_new_exact_tail(
    tmp_path: Path,
) -> None:
    pi = Path("/home/example/.local/bin/pi")
    if not pi.is_file():
        pytest.skip("installed Pi is unavailable")
    records = [json.loads(line) for line in session_payload().splitlines()]
    previous = compaction_entry()
    previous["id"] = "compact0"
    previous["summary"] = "## Goal\nPreserve the previous authoritative checkpoint."
    previous["details"]["summary_sha256"] = hashlib.sha256(previous["summary"].encode()).hexdigest()
    records.append(previous)
    records.extend(
        [
            {
                "type": "message",
                "id": "u2",
                "parentId": "compact0",
                "timestamp": "2026-09-02T00:00:03.000Z",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "new-exact-tail " * 30_000}],
                },
            },
            {
                "type": "message",
                "id": "a2",
                "parentId": "u2",
                "timestamp": "2026-09-02T00:00:04.000Z",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "The new tail was processed."}],
                    "provider": "qwen-r9700",
                    "model": "qwen3.8-27b-frozenlock",
                    "usage": {"input": 60_000, "output": 20},
                    "stopReason": "stop",
                },
            },
            {
                "type": "message",
                "id": "u3",
                "parentId": "a2",
                "timestamp": "2026-09-02T00:00:05.000Z",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "Keep this request verbatim."}],
                },
            },
            {
                "type": "message",
                "id": "a3",
                "parentId": "u3",
                "timestamp": "2026-09-02T00:00:06.000Z",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "This response remains exact."}],
                    "provider": "qwen-r9700",
                    "model": "qwen3.8-27b-frozenlock",
                    "usage": {"input": 90_000, "output": 20},
                    "stopReason": "stop",
                },
            },
        ]
    )
    payload = b"".join(
        json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
        for record in records
    )
    source, output = prepare(tmp_path, payload)
    semantic = output / "semantic-compaction"
    semantic.mkdir(mode=0o700)
    summary = str(compaction_entry(output)["summary"]).encode()
    write_sealed_summary_evidence(source, semantic, summary)

    result = invoke(source, output, pi)
    assert result.returncode == 0, result.stderr
    manifest = json.loads((semantic / "manifest.json").read_text(encoding="utf-8"))
    final = Path(manifest["compacted_session"]["path"])
    final_records = [json.loads(line) for line in final.read_text(encoding="utf-8").splitlines()]
    assert final_records[-1]["type"] == "compaction"
    assert final_records[-1]["id"] != "compact0"
    assert final_records[-2]["type"] == "thinking_level_change"
    assert final_records[-2]["parentId"] == "a3"
    assert final_records[-1]["parentId"] == final_records[-2]["id"]
    assert final_records[-1]["summary"].encode() == summary
    assert final_records[-1]["fromHook"] is True
