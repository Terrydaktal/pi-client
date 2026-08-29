from __future__ import annotations

import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / "scripts" / "pi-remote-qwen"


def test_unique_profile_is_a_strict_attachment_lane() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")
    for required in (
        "profile unique",
        "authenticated B7/UNIQUE attachment",
        "QWEN_DFLASH2_BEST_FIRST_B7_REQUIRED=1",
        "QWEN_UNIQUE_DEPTH_MIXED_REQUIRED=1",
        "QWEN_UNIQUE_DEPTH_MIXED_CAPABILITY_SHA256",
        "QWEN_UNIQUE_PAGE64_EXTENSION_SHA256",
        "QWEN_UNIQUE_ATTENTION_EXTENSION_SHA256",
        "QWEN_FIXED_SLOT_TARGET_ONLY_ORACLE=0",
        "remote UNIQUE backend is not using fixed-slot mamba cache mode none",
        "remote agent262 backend is not using aligned Mamba retention",
        "unique is attachment-only",
    ):
        assert required in source

    dry_run = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "unique",
            "--reuse-existing",
            "--thinking",
            "xhigh",
            "--local-port",
            "8001",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert dry_run.returncode == 0, dry_run.stderr
    assert "profile/lane: unique / dflash" in dry_run.stdout
    assert "262K opt-in:  1" in dry_run.stdout
    assert "fast path:    1" in dry_run.stdout
    assert "decoder:       authenticated B7/UNIQUE attachment" in dry_run.stdout


def test_unique_profile_never_starts_an_unqualified_backend() -> None:
    result = subprocess.run(
        [
            str(LAUNCHER),
            "--no-install",
            "--profile",
            "unique",
            "--thinking",
            "xhigh",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 2
    assert "unique is attachment-only" in result.stderr
    assert "checking pi-user@backend.example.invalid" not in result.stderr


def test_unique_profile_rejects_non_dflash_lane() -> None:
    result = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "unique",
            "--reuse-existing",
            "--lane",
            "tree",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 2
    assert "unique requires the DFlash lane" in result.stderr
