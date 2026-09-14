import hashlib
import json
import stat
import subprocess
import uuid
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SANITIZER = ROOT / "scripts" / "qwen-pi-session-sanitize"
DROP_SCHEMA = "qwen-pi-session-sanitize-drop-v1"
THINKING_SCHEMA = "qwen-pi-session-sanitize-thinking-v1"


def message(
    entry_id: str,
    parent_id: str | None,
    role: str,
    content: list[dict[str, Any]],
    **extra: Any,
) -> dict[str, Any]:
    return {
        "type": "message",
        "id": entry_id,
        "parentId": parent_id,
        "timestamp": "2026-09-02T00:00:00.000Z",
        "message": {"role": role, "content": content, **extra},
    }


def assistant(
    entry_id: str,
    parent_id: str,
    text: str,
    *,
    stop_reason: str = "stop",
) -> dict[str, Any]:
    return message(
        entry_id,
        parent_id,
        "assistant",
        [{"type": "text", "text": text}],
        provider="qwen-r9700",
        model="qwen3.8-27b-frozenlock",
        stopReason=stop_reason,
        usage={"input": 100, "output": 10},
    )


def tool_call(entry_id: str, parent_id: str, call_id: str = "call-1") -> dict[str, Any]:
    return message(
        entry_id,
        parent_id,
        "assistant",
        [
            {"type": "thinking", "thinking": "Inspect it."},
            {"type": "toolCall", "id": call_id, "name": "read", "arguments": {"path": "x"}},
        ],
        provider="qwen-r9700",
        model="qwen3.8-27b-frozenlock",
        stopReason="toolUse",
        usage={"input": 100, "output": 10},
    )


def tool_result(
    entry_id: str,
    parent_id: str,
    call_id: str = "call-1",
    tool_name: str = "read",
) -> dict[str, Any]:
    return message(
        entry_id,
        parent_id,
        "toolResult",
        [{"type": "text", "text": "evidence"}],
        toolCallId=call_id,
        toolName=tool_name,
        isError=False,
    )


def session(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "type": "session",
            "version": 3,
            "id": str(uuid.uuid4()),
            "timestamp": "2026-09-02T00:00:00.000Z",
            "cwd": "/tmp",
        },
        *entries,
    ]


def encode(entries: list[dict[str, Any]]) -> bytes:
    return b"".join(
        f"{json.dumps(entry, ensure_ascii=False, separators=(',', ':'))}\n".encode()
        for entry in entries
    )


def write_source(path: Path, entries: list[dict[str, Any]]) -> bytes:
    data = encode(entries)
    path.write_bytes(data)
    path.chmod(0o600)
    return data


def write_drop_manifest(path: Path, source_data: bytes, entry_ids: list[str]) -> str:
    document = {
        "schema": DROP_SCHEMA,
        "source_sha256": hashlib.sha256(source_data).hexdigest(),
        "drops": [
            {"entry_id": entry_id, "reason": "explicit_unfinished_assistant_stop"}
            for entry_id in entry_ids
        ],
    }
    data = json.dumps(document, sort_keys=True).encode()
    path.write_bytes(data)
    path.chmod(0o600)
    return hashlib.sha256(data).hexdigest()


def write_thinking_manifest(
    path: Path,
    source_data: bytes,
    entry_id: str,
    thinking_blocks: list[dict[str, Any]],
    *,
    thinking_digest: str | None = None,
) -> str:
    canonical = (
        json.dumps(
            thinking_blocks, ensure_ascii=False, separators=(",", ":"), sort_keys=True
        )
        + "\n"
    ).encode()
    document = {
        "schema": THINKING_SCHEMA,
        "source_sha256": hashlib.sha256(source_data).hexdigest(),
        "scrubs": [
            {
                "entry_id": entry_id,
                "reason": "proven_periodic_reasoning_contamination",
                "thinking_blocks_sha256": thinking_digest
                or hashlib.sha256(canonical).hexdigest(),
            }
        ],
    }
    data = json.dumps(document, sort_keys=True).encode()
    path.write_bytes(data)
    path.chmod(0o600)
    return hashlib.sha256(data).hexdigest()


def invoke(*arguments: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [str(SANITIZER), *arguments],
        check=False,
        capture_output=True,
        text=True,
    )


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def full_fixture() -> list[dict[str, Any]]:
    return session(
        [
            message("u0", None, "user", [{"type": "text", "text": "Fix it."}]),
            assistant("abort", "u0", "Operation aborted", stop_reason="aborted"),
            message("resume-1", "abort", "user", [{"type": "text", "text": "resume"}]),
            tool_call("call-entry", "resume-1"),
            tool_result("result-entry", "call-entry"),
            assistant(
                "unfinished",
                "result-entry",
                "Now re-testing the extension load via jiti (as pi does):",
            ),
            message("resume-2", "unfinished", "user", [{"type": "text", "text": "resume"}]),
            assistant("final", "resume-2", "The test now passes."),
        ]
    )


def test_create_only_derivation_is_source_bound_and_preserves_tool_transaction(
    tmp_path: Path,
) -> None:
    source = tmp_path / "source.jsonl"
    source_data = write_source(source, full_fixture())
    authorization = tmp_path / "drop.json"
    authorization_digest = write_drop_manifest(authorization, source_data, ["unfinished"])
    output_root = tmp_path / "derived"

    result = invoke(
        "--session",
        str(source),
        "--drop-manifest",
        str(authorization),
        "--drop-manifest-sha256",
        authorization_digest,
        "--output-root",
        str(output_root),
    )

    assert result.returncode == 0, result.stderr
    manifest = json.loads(result.stdout)
    transcript_path = Path(manifest["derived_session"]["path"])
    derived = read_jsonl(transcript_path)
    by_id = {entry.get("id"): entry for entry in derived}

    assert source.read_bytes() == source_data
    assert [item["entry_id"] for item in manifest["dropped_entries"]] == [
        "abort",
        "resume-1",
        "unfinished",
        "resume-2",
    ]
    assert manifest["drop_reason_counts"] == {
        "assistant_aborted_control": 1,
        "explicit_unfinished_assistant_stop": 1,
        "superseded_resume_control": 2,
    }
    assert by_id["call-entry"]["parentId"] == "u0"
    assert by_id["result-entry"]["parentId"] == "call-entry"
    assert by_id["final"]["parentId"] == "result-entry"
    assert manifest["provider_context_audit"]["derived"]["tool_ledger"]["active_tool_call_ids"] == [
        "call-1"
    ]
    assert manifest["provider_context_audit"]["derived"]["tool_ledger"][
        "active_tool_result_ids"
    ] == ["call-1"]
    assert manifest["source"]["sha256"] == hashlib.sha256(source_data).hexdigest()
    assert manifest["authorization"]["sha256"] == authorization_digest
    assert (
        manifest["derived_session"]["sha256"]
        == hashlib.sha256(transcript_path.read_bytes()).hexdigest()
    )
    assert (
        manifest["derived_session"]["authentication"]
        == "immutable_prefix_allow_append_only_jsonl_tail"
    )
    assert stat.S_IMODE(output_root.stat().st_mode) == 0o700
    assert stat.S_IMODE((output_root / "session").stat().st_mode) == 0o700
    assert stat.S_IMODE(transcript_path.stat().st_mode) == 0o600
    assert stat.S_IMODE((output_root / "manifest.json").stat().st_mode) == 0o600


def test_authenticated_thinking_scrub_preserves_completed_tool_transaction(
    tmp_path: Path,
) -> None:
    thinking = [{"type": "thinking", "thinking": "plan\n" * 128}]
    source = tmp_path / "source.jsonl"
    call = tool_call("call-entry", "u0")
    call["message"]["content"] = [
        *thinking,
        {"type": "text", "text": "Checking."},
        {"type": "toolCall", "id": "call-1", "name": "read", "arguments": {"path": "x"}},
    ]
    source_data = write_source(
        source,
        session(
            [
                message("u0", None, "user", [{"type": "text", "text": "Read."}]),
                call,
                tool_result("result-entry", "call-entry"),
                assistant("final", "result-entry", "Done."),
            ]
        ),
    )
    authorization = tmp_path / "thinking.json"
    digest = write_thinking_manifest(authorization, source_data, "call-entry", thinking)
    output_root = tmp_path / "derived"

    result = invoke(
        "--session",
        str(source),
        "--thinking-manifest",
        str(authorization),
        "--thinking-manifest-sha256",
        digest,
        "--output-root",
        str(output_root),
    )

    assert result.returncode == 0, result.stderr
    manifest = json.loads(result.stdout)
    derived = read_jsonl(Path(manifest["derived_session"]["path"]))
    derived_call = next(entry for entry in derived if entry.get("id") == "call-entry")
    assert derived_call["message"]["content"] == call["message"]["content"][1:]
    assert manifest["dropped_entries"] == []
    assert manifest["thinking_authorization"]["sha256"] == digest
    assert manifest["thinking_scrubbed_entries"][0]["entry_id"] == "call-entry"
    assert manifest["provider_context_audit"]["derived"]["tool_ledger"] == manifest[
        "provider_context_audit"
    ]["source"]["tool_ledger"]
    assert source.read_bytes() == source_data


def test_thinking_scrub_rejects_wrong_block_digest(tmp_path: Path) -> None:
    thinking = [{"type": "thinking", "thinking": "loop"}]
    source = tmp_path / "source.jsonl"
    call = tool_call("call-entry", "u0")
    call["message"]["content"] = [*thinking, *call["message"]["content"][1:]]
    source_data = write_source(
        source,
        session(
            [
                message("u0", None, "user", [{"type": "text", "text": "Read."}]),
                call,
                tool_result("result-entry", "call-entry"),
            ]
        ),
    )
    authorization = tmp_path / "thinking.json"
    digest = write_thinking_manifest(
        authorization,
        source_data,
        "call-entry",
        thinking,
        thinking_digest="0" * 64,
    )

    result = invoke(
        "--session",
        str(source),
        "--thinking-manifest",
        str(authorization),
        "--thinking-manifest-sha256",
        digest,
        "--analyze",
    )

    assert result.returncode == 1
    assert "thinking scrub call-entry digest mismatch" in result.stderr


def test_thinking_only_recovery_preserves_all_entries_and_visible_answers(tmp_path: Path) -> None:
    thinking = [{"type": "thinking", "thinking": "An authenticated failed scratchpad."}]
    answer = assistant("answer", "u2", "The visible answer must remain exact.")
    answer["message"]["content"] = thinking + answer["message"]["content"]
    entries = session([
        message("u0", None, "user", [{"type": "text", "text": "Inspect this example."}]),
        assistant("aborted", "u0", "A stopped response.", stop_reason="aborted"),
        message("resume", "aborted", "user", [{"type": "text", "text": "resume"}]),
        message("u2", "resume", "user", [{"type": "text", "text": "Continue the inspection."}]),
        answer,
    ])
    source = tmp_path / "source.jsonl"
    original = write_source(source, entries)
    authorization = tmp_path / "thinking.json"
    digest = write_thinking_manifest(authorization, original, "answer", thinking)
    result = invoke("--session", str(source), "--thinking-only",
                    "--thinking-manifest", str(authorization), "--thinking-manifest-sha256", digest,
                    "--output-root", str(tmp_path / "recovery"))
    assert result.returncode == 0, result.stderr
    plan = json.loads(result.stdout)
    assert plan["thinking_only"]
    assert plan["dropped_entries"] == [] and plan["reparented_entries"] == []
    derived_path = next((tmp_path / "recovery" / "session").glob("*.jsonl"))
    derived = [json.loads(line) for line in derived_path.read_text().splitlines()]
    assert derived[1:-1] == entries[1:-1]
    expected_answer = dict(answer)
    expected_answer["message"] = dict(answer["message"], content=answer["message"]["content"][1:])
    assert derived[-1] == expected_answer
    assert source.read_bytes() == original


def test_thinking_only_recovery_rejects_drop_authorization(tmp_path: Path) -> None:
    source = tmp_path / "source.jsonl"
    original = write_source(source, session([
        message("u0", None, "user", [{"type": "text", "text": "A request."}]),
        assistant("a0", "u0", "A retained response."),
    ]))
    authorization = tmp_path / "drops.json"
    digest = write_drop_manifest(authorization, original, ["a0"])
    result = invoke("--session", str(source), "--thinking-only", "--analyze",
                    "--drop-manifest", str(authorization), "--drop-manifest-sha256", digest)
    assert result.returncode == 1
    assert "cannot be combined with a drop manifest" in result.stderr
    assert source.read_bytes() == original


def test_thinking_only_preserves_an_archived_aborted_tool_transaction(tmp_path: Path) -> None:
    aborted = tool_call("aborted-call", "u0")
    aborted["message"]["stopReason"] = "aborted"
    aborted["message"]["content"][1]["arguments"] = {
        "zeta": {"last": 2, "first": 1}, "alpha": "preserve insertion order"
    }
    answer = assistant("answer", "aborted-call", "The completed answer remains.")
    thinking = [{"type": "thinking", "thinking": "An authenticated failed scratchpad."}]
    answer["message"]["content"] = thinking + answer["message"]["content"]
    entries = session([
        message("u0", None, "user", [{"type": "text", "text": "Inspect this example."}]),
        aborted, answer,
    ])
    source = tmp_path / "source.jsonl"
    original = write_source(source, entries)
    authorization = tmp_path / "thinking.json"
    digest = write_thinking_manifest(authorization, original, "answer", thinking)
    result = invoke("--session", str(source), "--thinking-only",
                    "--thinking-manifest", str(authorization),
                    "--thinking-manifest-sha256", digest,
                    "--output-root", str(tmp_path / "recovery"))
    assert result.returncode == 0, result.stderr
    plan = json.loads(result.stdout)
    source_ledger = plan["provider_context_audit"]["source"]["tool_ledger"]
    assert source_ledger == plan["provider_context_audit"]["derived"]["tool_ledger"]
    assert source_ledger["validation"] == "exact_preservation_of_existing_history"
    assert source_ledger["active_tool_call_ids"] == ["call-1"]
    assert source_ledger["active_tool_result_ids"] == []
    derived = read_jsonl(next((tmp_path / "recovery" / "session").glob("*.jsonl")))
    assert derived[:3] == entries[:3]
    before_arguments = aborted["message"]["content"][1]["arguments"]
    after_arguments = derived[2]["message"]["content"][1]["arguments"]
    assert json.dumps(after_arguments) == json.dumps(before_arguments)
    assert source.read_bytes() == original


def test_thinking_only_change_verifier_rejects_changes_to_tool_arguments() -> None:
    import copy
    import runpy

    module = runpy.run_path(str(SANITIZER))
    entries = session([tool_call("call-entry", "u0")])
    altered = copy.deepcopy(entries)
    altered[1]["message"]["content"] = altered[1]["message"]["content"][1:]
    altered[1]["message"]["content"][0]["arguments"]["path"] = "changed"
    try:
        module["verify_thinking_only_changes"](entries, altered, {"call-entry": []})
    except module["SanitizeError"] as error:
        assert "unauthenticated content" in str(error)
    else:
        raise AssertionError("tool argument mutation was accepted")


def test_thinking_only_recovery_cannot_create_an_empty_assistant_message(tmp_path: Path) -> None:
    thinking = [{"type": "thinking", "thinking": "Only a scratchpad, no completed answer."}]
    source = tmp_path / "source.jsonl"
    original = write_source(source, session([
        message("u0", None, "user", [{"type": "text", "text": "A request."}]),
        message("a0", "u0", "assistant", thinking, stopReason="stop"),
    ]))
    authorization = tmp_path / "thinking.json"
    digest = write_thinking_manifest(authorization, original, "a0", thinking)
    result = invoke("--session", str(source), "--thinking-only", "--analyze",
                    "--thinking-manifest", str(authorization), "--thinking-manifest-sha256", digest)
    assert result.returncode == 1
    assert "not an eligible completed assistant entry" in result.stderr
    assert source.read_bytes() == original


def test_normal_stop_is_not_inferred_from_action_announcement(tmp_path: Path) -> None:
    source = tmp_path / "source.jsonl"
    entries = session(
        [
            message("u0", None, "user", [{"type": "text", "text": "Continue."}]),
            assistant("abort", "u0", "Operation aborted", stop_reason="error"),
            assistant(
                "announced",
                "abort",
                "Let me construct and run the exact test now.",
            ),
        ]
    )
    write_source(source, entries)

    result = invoke("--session", str(source), "--analyze")

    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout)
    assert [item["entry_id"] for item in report["dropped_entries"]] == ["abort"]
    assert "announced" in report["kept_entry_ids"]
    assert report["publication"] == "analysis_only"


def test_terminal_resume_is_retained_because_no_later_work_supersedes_it(tmp_path: Path) -> None:
    source = tmp_path / "source.jsonl"
    entries = session(
        [
            message("u0", None, "user", [{"type": "text", "text": "Continue."}]),
            assistant("abort", "u0", "Operation aborted", stop_reason="aborted"),
            message("resume", "abort", "user", [{"type": "text", "text": "resume"}]),
        ]
    )
    write_source(source, entries)

    result = invoke("--session", str(source), "--analyze")

    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout)
    assert [item["entry_id"] for item in report["dropped_entries"]] == ["abort"]
    assert report["kept_entry_ids"] == ["u0", "resume"]
    assert report["reparented_entries"] == [
        {
            "entry_id": "resume",
            "from_parent_id": "abort",
            "through_dropped_entry_ids": ["abort"],
            "to_parent_id": "u0",
        }
    ]


def test_duplicate_user_retry_separated_only_by_error_is_superseded(
    tmp_path: Path,
) -> None:
    source = tmp_path / "source.jsonl"
    retry_content = [
        {"type": "text", "text": "resume, there are backend issues atm so try again"}
    ]
    entries = session(
        [
            message("retry-1", None, "user", retry_content),
            assistant("failed", "retry-1", "", stop_reason="error"),
            message("retry-2", "failed", "user", retry_content),
            tool_call("call-entry", "retry-2"),
            tool_result("result-entry", "call-entry"),
        ]
    )
    write_source(source, entries)

    result = invoke("--session", str(source), "--analyze")

    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout)
    assert report["drop_reason_counts"] == {
        "assistant_error_control": 1,
        "superseded_duplicate_user_control": 1,
    }
    assert [item["entry_id"] for item in report["dropped_entries"]] == [
        "retry-1",
        "failed",
    ]
    assert report["kept_entry_ids"] == ["retry-2", "call-entry", "result-entry"]


def test_drop_manifest_must_be_cli_pinned_and_bind_exact_source(tmp_path: Path) -> None:
    source = tmp_path / "source.jsonl"
    source_data = write_source(source, full_fixture())
    authorization = tmp_path / "drop.json"
    digest = write_drop_manifest(authorization, source_data, ["unfinished"])

    unpinned = invoke("--session", str(source), "--drop-manifest", str(authorization), "--analyze")
    wrong_digest = invoke(
        "--session",
        str(source),
        "--drop-manifest",
        str(authorization),
        "--drop-manifest-sha256",
        "0" * 64,
        "--analyze",
    )
    different_source = tmp_path / "different.jsonl"
    write_source(
        different_source,
        session([message("u0", None, "user", [{"type": "text", "text": "different"}])]),
    )
    wrong_source = invoke(
        "--session",
        str(different_source),
        "--drop-manifest",
        str(authorization),
        "--drop-manifest-sha256",
        digest,
        "--analyze",
    )

    assert unpinned.returncode == 1
    assert "must be supplied together" in unpinned.stderr
    assert wrong_digest.returncode == 1
    assert "digest mismatch" in wrong_digest.stderr
    assert wrong_source.returncode == 1
    assert "does not bind the exact source" in wrong_source.stderr


def test_explicit_authorization_cannot_drop_a_tool_call_or_result(tmp_path: Path) -> None:
    source = tmp_path / "source.jsonl"
    entries = session(
        [
            message("u0", None, "user", [{"type": "text", "text": "Read."}]),
            tool_call("call-entry", "u0"),
            tool_result("result-entry", "call-entry"),
            assistant("final", "result-entry", "Done."),
        ]
    )
    source_data = write_source(source, entries)
    for entry_id in ("call-entry", "result-entry"):
        authorization = tmp_path / f"drop-{entry_id}.json"
        digest = write_drop_manifest(authorization, source_data, [entry_id])
        result = invoke(
            "--session",
            str(source),
            "--drop-manifest",
            str(authorization),
            "--drop-manifest-sha256",
            digest,
            "--analyze",
        )
        assert result.returncode == 1
        assert "not a no-tool assistant" in result.stderr


def test_provider_filtered_tool_call_and_orphan_result_fail_closed(tmp_path: Path) -> None:
    filtered_source = tmp_path / "filtered.jsonl"
    bad_call = tool_call("call-entry", "u0")
    bad_call["message"]["stopReason"] = "error"
    write_source(
        filtered_source,
        session(
            [
                message("u0", None, "user", [{"type": "text", "text": "Read."}]),
                bad_call,
                tool_result("result-entry", "call-entry"),
            ]
        ),
    )
    orphan_source = tmp_path / "orphan.jsonl"
    write_source(
        orphan_source,
        session(
            [
                message("u0", None, "user", [{"type": "text", "text": "Read."}]),
                tool_result("result-entry", "u0", call_id="missing"),
            ]
        ),
    )

    filtered = invoke("--session", str(filtered_source), "--analyze")
    orphan = invoke("--session", str(orphan_source), "--analyze")

    assert filtered.returncode == 1
    assert "provider-filtered error response" in filtered.stderr
    assert orphan.returncode == 1
    assert "has no preceding tool call" in orphan.stderr


def test_publication_refuses_existing_output_root(tmp_path: Path) -> None:
    source = tmp_path / "source.jsonl"
    write_source(
        source,
        session(
            [
                message("u0", None, "user", [{"type": "text", "text": "Continue."}]),
                assistant("abort", "u0", "Operation aborted", stop_reason="aborted"),
                assistant("final", "abort", "Done."),
            ]
        ),
    )
    output_root = tmp_path / "existing"
    output_root.mkdir()

    result = invoke("--session", str(source), "--output-root", str(output_root))

    assert result.returncode == 1
    assert "output root already exists" in result.stderr


def test_strict_jsonl_and_message_validation_rejects_ambiguous_input(tmp_path: Path) -> None:
    malformed_content = tmp_path / "malformed-content.jsonl"
    entries = session(
        [
            {
                "type": "message",
                "id": "u0",
                "parentId": None,
                "message": {"role": "user", "content": ["not-a-content-block"]},
            }
        ]
    )
    write_source(malformed_content, entries)
    unterminated = tmp_path / "unterminated.jsonl"
    unterminated.write_bytes(encode(session([])).rstrip(b"\n"))
    unterminated.chmod(0o600)

    malformed = invoke("--session", str(malformed_content), "--analyze")
    partial = invoke("--session", str(unterminated), "--analyze")

    assert malformed.returncode == 1
    assert "malformed content blocks" in malformed.stderr
    assert partial.returncode == 1
    assert "unterminated final JSONL record" in partial.stderr
