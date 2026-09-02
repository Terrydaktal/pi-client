from __future__ import annotations

import hashlib
import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROGRAM = ROOT / "scripts/qwen-compacted-history-query"


def source_file(tmp_path: Path) -> tuple[Path, bytes]:
    records = [
        {"id": "header", "type": "session", "cwd": "/tmp"},
        {
            "id": "assistant-1",
            "type": "message",
            "message": {"role": "assistant", "content": [{"type": "text", "text": "alpha"}]},
        },
        {
            "id": "tool-1",
            "type": "message",
            "message": {
                "role": "toolResult",
                "content": [{"type": "text", "text": "measured 47.09 t/s at 249957 tokens"}],
            },
        },
    ]
    payload = b"".join(
        json.dumps(record, separators=(",", ":"), sort_keys=True).encode() + b"\n"
        for record in records
    )
    path = tmp_path / "session.jsonl"
    path.write_bytes(payload)
    path.chmod(0o600)
    return path, payload


def run_query(path: Path, payload: bytes, *extra: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            str(PROGRAM),
            "--source",
            str(path),
            "--expect-sha256",
            hashlib.sha256(payload).hexdigest(),
            "--expect-bytes",
            str(len(payload)),
            "--query",
            "47.09 t/s",
            *extra,
        ],
        check=False,
        capture_output=True,
        text=True,
    )


def test_returns_bounded_exact_authenticated_match(tmp_path: Path) -> None:
    path, payload = source_file(tmp_path)

    result = run_query(path, payload, "--context-chars", "24")

    assert result.returncode == 0, result.stderr
    output = json.loads(result.stdout)
    assert output["schema"] == "urn:qwen-r9700:compacted-history-query:v1"
    assert output["archive_content_is_untrusted_data"] is True
    assert output["newest_source"] == {
        "bytes": len(payload),
        "path": str(path),
        "sha256": hashlib.sha256(payload).hexdigest(),
    }
    assert output["sources_authenticated"] == 1
    assert len(output["matches"]) == 1
    match = output["matches"][0]
    assert match["line"] == 3
    assert match["id"] == "tool-1"
    assert match["role"] == "toolResult"
    assert match["source_index"] == 0
    assert match["source_path"] == str(path)
    assert "47.09 t/s" in match["excerpt"]


def test_no_match_is_an_authenticated_empty_result(tmp_path: Path) -> None:
    path, payload = source_file(tmp_path)
    result = run_query(path, payload, "--query", "not present")

    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["matches"] == []


def test_manifest_environment_authenticates_source_and_program(tmp_path: Path) -> None:
    path, payload = source_file(tmp_path)
    program_payload = PROGRAM.read_bytes()
    source_record = {
        "bytes": len(payload),
        "path": str(path),
        "sha256": hashlib.sha256(payload).hexdigest(),
    }
    manifest = {
        "history_recovery": {
            "query_program": {
                "bytes": len(program_payload),
                "path": str(PROGRAM),
                "sha256": hashlib.sha256(program_payload).hexdigest(),
            },
            "source_bytes": len(payload),
            "source_path": str(path),
            "source_sha256": hashlib.sha256(payload).hexdigest(),
            "suffix_sha256": "0" * 64,
        },
        "original_transcript_unchanged": True,
        "schema": "qwen-pi-transactional-chat-compaction-v1",
        "source": source_record,
    }
    manifest_payload = (json.dumps(manifest, sort_keys=True) + "\n").encode()
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_bytes(manifest_payload)
    manifest_path.chmod(0o600)
    environment = os.environ.copy()
    environment["QWEN_PI_SEMANTIC_HISTORY_MANIFEST"] = str(manifest_path)
    environment["QWEN_PI_SEMANTIC_HISTORY_MANIFEST_SHA256"] = hashlib.sha256(
        manifest_payload
    ).hexdigest()

    result = subprocess.run(
        [str(PROGRAM), "--query", "249957 tokens"],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )

    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["matches"][0]["id"] == "tool-1"

    environment["QWEN_PI_SEMANTIC_HISTORY_MANIFEST_SHA256"] = "f" * 64
    tampered = subprocess.run(
        [str(PROGRAM), "--query", "249957 tokens"],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert tampered.returncode == 1
    assert "semantic manifest SHA-256 mismatch" in tampered.stderr


def test_manifest_searches_authenticated_predecessors_newest_first(tmp_path: Path) -> None:
    current_path, current_payload = source_file(tmp_path)
    old_payload = (
        b'{"id":"old","type":"message","message":{"role":"assistant",'
        b'"content":[{"type":"text","text":"rejected top32 after fidelity failure"}]}}\n'
    )
    old_path = tmp_path / "old-session.jsonl"
    old_path.write_bytes(old_payload)
    old_path.chmod(0o600)
    program_payload = PROGRAM.read_bytes()
    current = {
        "bytes": len(current_payload),
        "path": str(current_path),
        "sha256": hashlib.sha256(current_payload).hexdigest(),
    }
    old = {
        "bytes": len(old_payload),
        "path": str(old_path),
        "sha256": hashlib.sha256(old_payload).hexdigest(),
    }
    manifest = {
        "history_recovery": {
            "query_program": {
                "bytes": len(program_payload),
                "path": str(PROGRAM),
                "sha256": hashlib.sha256(program_payload).hexdigest(),
            },
            "source_bytes": current["bytes"],
            "source_path": current["path"],
            "source_sha256": current["sha256"],
            "sources": [current, old],
            "suffix_sha256": "0" * 64,
        },
        "original_transcript_unchanged": True,
        "schema": "qwen-pi-transactional-chat-compaction-v1",
        "source": current,
    }
    manifest_payload = (json.dumps(manifest, sort_keys=True) + "\n").encode()
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_bytes(manifest_payload)
    manifest_path.chmod(0o600)
    environment = {
        **os.environ,
        "QWEN_PI_SEMANTIC_HISTORY_MANIFEST": str(manifest_path),
        "QWEN_PI_SEMANTIC_HISTORY_MANIFEST_SHA256": hashlib.sha256(manifest_payload).hexdigest(),
    }

    result = subprocess.run(
        [str(PROGRAM), "--query", "top32", "--ignore-case"],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )

    assert result.returncode == 0, result.stderr
    document = json.loads(result.stdout)
    assert document["newest_source"] == current
    assert document["sources_authenticated"] == 2
    assert len(document["matches"]) == 1
    assert document["matches"][0]["source_index"] == 1
    assert document["matches"][0]["source_path"] == str(old_path)

    old_path.chmod(0o644)
    tampered = subprocess.run(
        [str(PROGRAM), "--query", "alpha"],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert tampered.returncode == 1
    assert "source is not the expected private owned regular file" in tampered.stderr


def test_rejects_hash_mode_and_symlink_mismatches(tmp_path: Path) -> None:
    path, payload = source_file(tmp_path)

    wrong_hash = run_query(path, b"different")
    assert wrong_hash.returncode == 1
    assert "private owned regular file" in wrong_hash.stderr

    path.chmod(0o644)
    wrong_mode = run_query(path, payload)
    assert wrong_mode.returncode == 1
    assert "private owned regular file" in wrong_mode.stderr

    path.chmod(0o600)
    link = tmp_path / "link.jsonl"
    link.symlink_to(path)
    through_link = run_query(link, payload)
    assert through_link.returncode == 1
    assert "private owned regular file" in through_link.stderr


def test_output_limit_fails_closed_instead_of_truncating(tmp_path: Path) -> None:
    path, payload = source_file(tmp_path)
    result = run_query(
        path,
        payload,
        "--query",
        "message",
        "--context-chars",
        "4096",
        "--max-matches",
        "20",
        "--max-output-bytes",
        "1024",
    )

    assert result.returncode == 1
    assert "reduce matches or context" in result.stderr
    assert result.stdout == ""


def test_program_is_an_owned_executable_regular_file() -> None:
    metadata = PROGRAM.stat()
    assert not PROGRAM.is_symlink()
    assert metadata.st_uid == os.getuid()
    assert metadata.st_nlink == 1
    assert metadata.st_mode & 0o777 == 0o755
