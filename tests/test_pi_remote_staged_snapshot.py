from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / "scripts" / "pi-remote-qwen"
VERIFIER = ROOT / "scripts" / "qwen-snapshot-verify"


def _launcher(
    home: Path, *arguments: str, launcher: Path = LAUNCHER
) -> subprocess.CompletedProcess[str]:
    fake_bin = home / "fake-bin"
    fake_bin.mkdir(parents=True, exist_ok=True)
    fake_ssh = fake_bin / "ssh"
    fake_ssh.write_text("#!/bin/sh\nexit 17\n", encoding="utf-8")
    fake_ssh.chmod(0o755)

    fake_pi = home / "fake-pi"
    fake_pi.write_text(
        "#!/bin/sh\nif [ \"${1-}\" = --version ]; then\n    printf '%s\\n' 0.84.2\nfi\n",
        encoding="utf-8",
    )
    fake_pi.chmod(0o755)
    pi_link = home / ".local" / "bin" / "pi"
    pi_link.parent.mkdir(parents=True, exist_ok=True)
    if not pi_link.exists():
        pi_link.symlink_to(fake_pi)

    environment = os.environ.copy()
    environment["HOME"] = str(home)
    environment["PATH"] = f"{fake_bin}:{environment['PATH']}"
    environment.pop("QWEN_PI_QUALIFICATION_GREEDY", None)
    return subprocess.run(
        [str(launcher), "--no-install", *arguments],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )


def _snapshot_transcript(path: Path) -> None:
    records = (
        {"type": "session", "id": "01234567-89ab-cdef-0123-456789abcdef"},
        {"type": "message", "message": {"usage": {"input": 186_294}}},
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "".join(json.dumps(record, separators=(",", ":")) + "\n" for record in records),
        encoding="utf-8",
    )


def test_snapshot_bootstrap_dry_run_exposes_bounded_stage_geometry() -> None:
    result = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--live62",
            "--snapshot-bootstrap",
            "--snapshot-session-id",
            "pi-staged-test",
            "--session",
            "/tmp/not-opened-during-dry-run.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr
    assert "snapshot staging: 8258-token root + 8240-token increments" in result.stdout


def test_running_launcher_uses_a_sealed_source_after_project_file_changes(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    shutil.copytree(ROOT / "scripts", project / "scripts")
    shutil.copytree(ROOT / "integrations", project / "integrations")
    launcher = project / "scripts/pi-remote-qwen"
    home = tmp_path / "home"
    transcript = home / (
        "sessions/2026-09-01T00-00-00-000Z_01234567-89ab-cdef-0123-456789abcdef.jsonl"
    )
    _snapshot_transcript(transcript)

    fake_bin = home / "fake-bin"
    fake_bin.mkdir(parents=True)
    marker = tmp_path / "ssh-entered"
    release = tmp_path / "release-ssh"
    fake_ssh = fake_bin / "ssh"
    fake_ssh.write_text(
        "#!/bin/sh\n"
        ': > "$SEAL_TEST_MARKER"\n'
        'while [ ! -e "$SEAL_TEST_RELEASE" ]; do sleep 0.01; done\n'
        "exit 17\n",
        encoding="utf-8",
    )
    fake_ssh.chmod(0o755)
    fake_pi = home / "fake-pi"
    fake_pi.write_text(
        '#!/bin/sh\nif [ "${1-}" = --version ]; then printf "%s\\n" 0.84.2; fi\n',
        encoding="utf-8",
    )
    fake_pi.chmod(0o755)
    pi_link = home / ".local/bin/pi"
    pi_link.parent.mkdir(parents=True)
    pi_link.symlink_to(fake_pi)
    environment = os.environ.copy()
    environment.update(
        {
            "HOME": str(home),
            "PATH": f"{fake_bin}:{environment['PATH']}",
            "SEAL_TEST_MARKER": str(marker),
            "SEAL_TEST_RELEASE": str(release),
        }
    )

    process = subprocess.Popen(
        [
            str(launcher),
            "--no-install",
            "--live62",
            "--snapshot-bootstrap",
            "--snapshot-session-id",
            "pi-sealed-source-test",
            "--session",
            str(transcript),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=environment,
    )
    deadline = time.monotonic() + 10
    while not marker.exists() and process.poll() is None and time.monotonic() < deadline:
        time.sleep(0.01)
    assert marker.exists(), process.communicate(timeout=1)

    launcher.write_text("this is deliberately invalid shell syntax (\n", encoding="utf-8")
    release.touch()
    stdout, stderr = process.communicate(timeout=10)

    assert process.returncode == 17, (stdout, stderr)
    assert "syntax error" not in stderr


def test_short_root_receipts_and_authenticated_head_use_the_transaction_contract() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")
    assert "snapshot_tokens=$SNAPSHOT_STAGE_MINIMUM_TOKENS" in source
    assert "snapshot_resume_prefix_tokens=$SNAPSHOT_STAGE_MINIMUM_TOKENS" in source
    assert source.count('--argjson minimum "$SNAPSHOT_STAGE_MINIMUM_TOKENS"') >= 3
    assert source.count('.prompt_tokens | type == "number" and . >= $minimum') == 2
    assert "and .prompt_tokens == $tokens" in source
    assert "and .store_drained == true" in source
    assert 'snapshot_authenticated_head="$snapshot_stage_journal/authenticated-head.json"' in source
    assert "publish_or_validate_authenticated_snapshot_head \\\n" in source
    assert "mode=0o400,\n        maximum_bytes=4 * 1024 * 1024" in source


def test_snapshot_dry_run_after_session_has_no_state_or_remote_side_effects(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"
    fake_bin = tmp_path / "fake-bin"
    fake_bin.mkdir()
    ssh_marker = tmp_path / "ssh-was-called"
    fake_ssh = fake_bin / "ssh"
    fake_ssh.write_text(
        f"#!/bin/sh\nprintf called > {ssh_marker}\nexit 97\n",
        encoding="utf-8",
    )
    fake_ssh.chmod(0o755)
    environment = os.environ.copy()
    environment["HOME"] = str(home)
    environment["PATH"] = f"{fake_bin}:{environment['PATH']}"

    result = subprocess.run(
        [
            str(LAUNCHER),
            "--no-install",
            "--live62",
            "--snapshot-bootstrap",
            "--snapshot-session-id",
            "pi-dry-run-test",
            "--session",
            str(tmp_path / "must-not-be-opened.jsonl"),
            "--dry-run",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )

    assert result.returncode == 0, result.stderr
    assert "snapshot staging: 8258-token root + 8240-token increments" in result.stdout
    assert "20260903T-live62-snapshot-compatible-v47-create-only/command.sh" in result.stdout
    assert not ssh_marker.exists()
    assert not (home / ".local/state/qwen-r9700").exists()


def test_snapshot_transaction_verifier_is_stable_and_reused_before_remote_start(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"
    transcript = home / (
        "sessions/2026-09-01T00-00-00-000Z_01234567-89ab-cdef-0123-456789abcdef.jsonl"
    )
    _snapshot_transcript(transcript)
    arguments = (
        "--live62",
        "--snapshot-bootstrap",
        "--snapshot-session-id",
        "pi-staged-test",
        "--session",
        str(transcript),
    )

    first = _launcher(home, *arguments)
    assert first.returncode == 17, first.stderr

    transaction = (
        home
        / ".local/state/qwen-r9700/pi-remote/snapshot-bootstrap-v5"
        / "searchtool-v1/pi-staged-test/main"
    )
    sealed_source = transaction / "qwen-snapshot-verify.py"
    sealed_controller = transaction / "qwen-snapshot-stage-controller"
    runtime_pin = transaction / "runtime-pin.json"
    adapter = transaction / "remote-verifier"
    journal = transaction / "journal"
    assert stat_mode(transaction) == 0o700
    assert stat_mode(journal) == 0o700
    assert stat_mode(sealed_controller) == 0o500
    assert stat_mode(sealed_source) == 0o400
    assert stat_mode(runtime_pin) == 0o400
    assert stat_mode(adapter) == 0o700
    assert (
        sealed_controller.read_bytes()
        == (ROOT / "scripts/qwen-snapshot-stage-controller").read_bytes()
    )
    assert sealed_source.read_bytes() == VERIFIER.read_bytes()
    controller_sha256 = hashlib.sha256(sealed_controller.read_bytes()).hexdigest()
    source_sha256 = hashlib.sha256(sealed_source.read_bytes()).hexdigest()
    assert json.loads(runtime_pin.read_text(encoding="utf-8")) == {
        "branch": "main",
        "controller_sha256": controller_sha256,
        "prompt_abi": "searchtool-v1",
        "schema": "urn:qwen-r9700:staged-snapshot-runtime-pin:v2",
        "session_id": "pi-staged-test",
        "stage_increment_tokens": 8240,
        "stage_minimum_tokens": 8258,
        "verifier_sha256": source_sha256,
    }
    adapter_payload = adapter.read_text(encoding="utf-8")
    assert f"readonly VERIFY_SOURCE_SHA256={source_sha256}" in adapter_payload
    assert "readonly VERIFY_REMOTE_HOST='pi-user@backend.example.invalid'" in adapter_payload
    assert 'sha256sum -- "$VERIFY_SOURCE"' in adapter_payload
    assert '/usr/bin/python3 - "$@" <"$VERIFY_SOURCE"' in adapter_payload
    identities = {
        sealed_controller: (
            sealed_controller.stat().st_ino,
            controller_sha256,
        ),
        sealed_source: (sealed_source.stat().st_ino, source_sha256),
        runtime_pin: (
            runtime_pin.stat().st_ino,
            hashlib.sha256(runtime_pin.read_bytes()).hexdigest(),
        ),
        adapter: (adapter.stat().st_ino, hashlib.sha256(adapter.read_bytes()).hexdigest()),
    }

    second = _launcher(home, *arguments)
    assert second.returncode == 17, second.stderr
    for path, identity in identities.items():
        assert (path.stat().st_ino, hashlib.sha256(path.read_bytes()).hexdigest()) == identity
    assert not list(transaction.glob(".remote-verifier.*"))
    assert not list(transaction.glob("bootstrap-clone-*"))


def test_existing_transaction_survives_launcher_relocation_and_missing_global_programs(
    tmp_path: Path,
) -> None:
    project = tmp_path / "first-project"
    shutil.copytree(ROOT / "scripts", project / "scripts")
    shutil.copytree(ROOT / "integrations", project / "integrations")
    home = tmp_path / "home"
    transcript = home / (
        "sessions/2026-09-01T00-00-00-000Z_01234567-89ab-cdef-0123-456789abcdef.jsonl"
    )
    _snapshot_transcript(transcript)
    arguments = (
        "--live62",
        "--snapshot-bootstrap",
        "--snapshot-session-id",
        "pi-relocated-test",
        "--session",
        str(transcript),
    )

    first = _launcher(home, *arguments, launcher=project / "scripts/pi-remote-qwen")
    assert first.returncode == 17, first.stderr
    transaction = (
        home
        / ".local/state/qwen-r9700/pi-remote/snapshot-bootstrap-v5"
        / "searchtool-v1/pi-relocated-test/main"
    )
    pinned_controller = transaction / "qwen-snapshot-stage-controller"
    pinned_verifier = transaction / "qwen-snapshot-verify.py"
    identities = {
        path: (path.stat().st_ino, hashlib.sha256(path.read_bytes()).hexdigest())
        for path in (pinned_controller, pinned_verifier, transaction / "runtime-pin.json")
    }

    relocated = tmp_path / "relocated-project"
    project.rename(relocated)
    (relocated / "scripts/qwen-snapshot-stage-controller").unlink()
    (relocated / "scripts/qwen-snapshot-verify").unlink()
    second = _launcher(home, *arguments, launcher=relocated / "scripts/pi-remote-qwen")

    assert second.returncode == 17, second.stderr
    for path, identity in identities.items():
        assert (path.stat().st_ino, hashlib.sha256(path.read_bytes()).hexdigest()) == identity
    source = (relocated / "scripts/pi-remote-qwen").read_text(encoding="utf-8")
    assert 'snapshot_plan_document=$("$snapshot_stage_controller"' in source
    assert 'snapshot_head=$("$snapshot_stage_controller"' in source


def stat_mode(path: Path) -> int:
    return path.stat().st_mode & 0o777


def test_staged_capture_never_treats_http_or_ref_existence_as_commit() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")
    capture = source[source.rindex("if ((snapshot_capture == 1)); then") :]

    assert "QWEN_PI_FIXED_SLOT_BOOTSTRAP_TOKEN_FILE" in source
    assert "urn:qwen-r9700:pi-fixed-slot-token-export:v1" in capture
    assert "--prepare-only" in capture
    assert "SNAPSHOT_STAGE_MINIMUM_TOKENS='8258'" in source
    assert "SNAPSHOT_STAGE_INCREMENT_TOKENS='8240'" in source
    assert "--verify-evidence-sha256" in capture
    assert "--verify-program" in capture
    assert ".store_drained == true" in capture
    assert "REMOTE_SNAPSHOT_REF_READY" not in source
    assert 'ref="$root/.qwen-250k-cache-v1/refs/' not in capture


def test_unresolved_repost_requires_absent_prior_runtime_and_owned_fresh_backend() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")

    assert "QWEN_FIXED_SLOT_SHORT_ROOT_CHECKPOINT=1" in source
    assert "surviving rolling-checkpoint processes" in source
    assert "authenticate_fresh_snapshot_backend" in source
    assert "QWEN_FIXED_SLOT_ROLLING_CHECKPOINT=1" in source
    assert '[[ $listener == *"pid=$server_pid,"* ]]' in source
    assert "snapshot_unresolved_started" in source
    assert "snapshot_fresh_backend_authenticated == 1" in source
    assert "--authorize-repost-unresolved" in source
    assert "more than one unresolved request" in source
    assert "stop_owned_remote_backend" in source
    assert "committed stages will be reused" in source
    assert "preserve_authenticated_live62" in source
    assert "leaving the authenticated live62 backend running for immediate attachment" in source
    assert "durable PID/start-time evidence" in source
    assert "snapshot_capture_authenticated == 1" in source


def test_live62_v14_gates_replay_only_and_checkpoint_recovery() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")

    assert (
        "LIVE62_V14_COMMAND_SHA256="
        "'d10bb7d38257ad0608be1b4bbb9154a9e42663975056696c42a685c519ad61fa'"
    ) in source
    assert (
        "LIVE62_V14_SITE_SHA256='76769aed69446162c1019b080170a847c6c472ac494df46ff159cd526434a7f3'"
    ) in source
    assert (
        "LIVE62_V14_MANIFEST_SHA256="
        "'71cb1865e35973b1d60fc7c8035aaf6931a33aaca402a5e760e3e0047c82b13f'"
    ) in source
    assert (
        "LIVE62_V10_COMMAND_SHA256="
        "'b3fb45eb7a68eef92c04867d69d8764c1439335bbe3356c7a4c18323f129d18a'"
    ) in source
    assert (
        "LIVE62_V10_SITE_SHA256='ea173177b6ba0995e91f0da1e83de0bda3f6fb6e010bbdf6a3a0ad8bb84fc4bd'"
    ) in source
    assert (
        "LIVE62_V10_MANIFEST_SHA256="
        "'688ff805cd123c5c2b94e787df8132aa52df80e9d3cb6c6759991ae4ffdbcf66'"
    ) in source
    assert "authenticate_live62_checkpoint_foundation" in source
    assert '/usr/bin/env -i PATH=/usr/bin PYTHONPATH="$foundation_source/src"' in source
    assert "PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -S" in source
    assert '"$qualifier" --shadow "$foundation_root"' in source
    assert ".prompt_tokens == 186294" in source
    assert ".short_root.prompt_tokens == 8258" in source
    assert ".scheduled_private_copies == 69" in source
    assert "QWEN_FIXED_SLOT_ORPHAN_FINALIZER=1" in source
    assert 'PYTHONPATH="$foundation_source/src"' in source
    assert "2a05650ec75105ec323a5cb150e0ffa8344708e74ca26dea3b057ab384b9bea6 5670" in source
    assert "48d99cfc6cc7b1e9ce071087357994556015f0347c570771cb1f97f0bc9e164d 116" in source
    assert "snapshot_capture == 1 && $live62_foundation_authenticated == 1" in source
    assert "authenticated live62 orphan-finalizer will reconcile" in source
    assert "QWEN_LIVE62_V10=1" in source
    assert "VLLM_NO_USAGE_STATS=1" in source
    assert "QWEN_LIVE62_V11_SITE_SHA256=" in source
    assert "QWEN_LIVE62_GDN_D7_DISCRIMINATOR=1" in source
    assert "QWEN_LIVE62_V12_SITE_SHA256=" in source
    assert "VLLM_DISABLE_REQUEST_ID_RANDOMIZATION=1" in source
    assert "QWEN_LIVE62_V13_SITE_SHA256=" in source
    assert "QWEN_FIXED_SLOT_PINNED_REPLAY_ONLY=1" in source
    assert "QWEN_LIVE62_V14_SITE_SHA256=" in source
    assert "QWEN_LIVE62_V15_REQUEST_SAFE_REPLAY=1" in source
    assert "QWEN_LIVE62_V15_SITE_SHA256=" in source
    assert "QWEN_LIVE62_V45_CAPTURE_CACHE_BYPASS=1" in source
    assert "QWEN_LIVE62_V45_SITE_SHA256=" in source
    assert "VLLM_ENFORCE_STRICT_TOOL_CALLING=1" in source
    assert "QWEN_LIVE62_V47_SITE_SHA256=" in source
    assert "QWEN_LIVE62_V38_QUEST_SUFFIX_REPLAY=1" not in source
    assert "QWEN_QUEST_SUFFIX_REPLAY=1" not in source
    assert "QWEN_W4_FUSED_GATE_PRECAST=1" in source
    assert "QWEN_W4_FUSED_GATE_PRECAST_PAIR_N=16" in source
    assert "53594481c4871d1b6c5ddd4ac28cad27514765207df5ed501ff5a91c70c447ed" in source
    assert "modern_resume_schedules_checkpoint_publication == false" in source
    assert "checkpoint_publication_requires_checkpoint_mode == true" in source
    assert "fa7022682ac8f985dafe6e1dc621c6394a7a534d9bea55247f7e1b4f61d9366d" in source
    assert "c848ced6f790d1974b421231f84fbceb907ecd30f1bb1156b4a41d24c61874f0" in source
    assert "ecab90ac87afba525f2b19f4da0ab4e0901021d0f19adcda4cc2562f7aa68040" in source
    assert "QWEN_LIVE62_GDN_BINDER_SHA256=" in source
    assert "QWEN_LIVE62_GDN_SOURCE_SHA256=" in source
    pythonpath_gate = (
        '[[ $pythonpath == "$live62_root:$live62_v45_root:'
        "$project/artifacts/qualifications/20260901T-live62-snapshot-compatible-v15-create-only:$live62_fused_root:"
        "$live62_base_v14_root:"
        "$live62_v13_root:$live62_v12_root:$live62_v11_root:"
        '$live62_v10_root:$live62_v7_root:"* ]]'
    )
    assert pythonpath_gate in source
    assert "retains a forbidden full-tree vLLM shadow" in source

    for digest in (
        "4b5d19d948c063698fb965b3989f1ec0d7b84df50f0c8ab5eb2e760fbb3cb1eb",
        "2983f83c043eee0ff70a75915d67dd4ac9b910f82754761137c1589c8645f465",
        "0c9df99afe99ea5f8acca65dc5bd5a5008199cc8e041611bb870128f9b426fdc",
        "cda557df6b3f74be2a8ce0cc9a2dc686c9c51d4fd7fdd128322c926d31bc6ec7",
        "dc0c33eb5fec1b57bf9d4ba5b2a7030d0abecc327ec08bd218a5487317f928ba",
        "9d59cc8582b2657b1adfc371bba505ed4841b756a004333d7a18113a7f0fc5f0",
        "f7da12bcbefd08ff14c267e42308b797253521b87abd621239fa03139e4ddfb0",
        "5bcb4580d4ec526e54c1ef7111730d8535dd8bade67a89411b609305ec988a14",
        "cb2b7677ad86e8e7de4ace09e4e2ef60e319df740d7c1c1108e694937003c1b3",
        "ed7b44318ca74cfed92ee4fd3466d2a2bb1aa6454b93b11bcd05f60488d2b062",
        "fb7d52ca3ef9556a4fa58c366f2c00b9e7b6368369f1505bfa4105bae72d9a85",
        "ddaa76595252b3e584579972d88dd940221d88d6e138ed89b49266469bd2d98c",
        "31efd55386d49d6fb263a4be65546ae3dc398e5fc35e7f19f1debd15718552ab",
        "7a854d479fb3d7de3fdd48c5d5bb445660c4ec5bcfc70aae53b53ae230b55868",
        "04ce37c0cc89c69ac0b90e1af21045b1d560cd5b805286941caa2d669d7bfd73",
        "bf06db9101bdb92e29186f7bb16bcd5a42febf280418f3de2a3f079a14ebb445",
        "34e62b63ef5b13a0a12841a87f73e74ffc9248b0d7bf83328482b17bb9bf1113",
        "3ad5e1fee091baf5f3a1c7f7bb526afaa955f05deb0985b4c42e2eaa80e58d4b",
    ):
        assert digest in source


def test_semantic_history_recovery_uses_existing_bash_tool_without_abi_change() -> None:
    source = LAUNCHER.read_text(encoding="utf-8")

    assert 'compacted_history_query="$project_root/scripts/qwen-compacted-history-query"' in source
    assert "semantic_history_manifest_sha256=$(sha256sum" in source
    assert "QWEN_PI_SEMANTIC_HISTORY_MANIFEST=$semantic_history_manifest" in source
    assert "QWEN_PI_SEMANTIC_HISTORY_MANIFEST_SHA256=$semantic_history_manifest_sha256" in source
    assert ".history_recovery.query_program.sha256" in source
    assert ".history_recovery.sources[0] == (.source | {bytes, path, sha256})" in source
    assert '"$transaction_root/semantic-compaction/qwen-compacted-history-query"' in source
    assert "semantic compaction history-query program authentication failed" in source
    assert '--extension "$compacted_history_query"' not in source


def test_foundation_qualifier_imports_with_the_remote_preflight_pythonpath() -> None:
    qualifier = (
        ROOT / "overlays/vllm-fixed-slot-checkpoint-foundation-v1/"
        "qualify_checkpoint_foundation_shadow.py"
    )
    result = subprocess.run(
        [
            "/usr/bin/env",
            "-i",
            "PATH=/usr/bin",
            f"PYTHONPATH={ROOT / 'src'}",
            "PYTHONDONTWRITEBYTECODE=1",
            "/usr/bin/python3",
            "-S",
            str(qualifier),
            "--help",
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr
    assert "--shadow SHADOW" in result.stdout


def test_snapshot_bootstrap_rejects_unpinned_verifier_host() -> None:
    result = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--remote",
            "different-host",
            "--live62",
            "--snapshot-bootstrap",
            "--snapshot-session-id",
            "pi-staged-test",
            "--session",
            "/tmp/not-opened-during-dry-run.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 2
    assert "requires the pinned verifier host pi-user@backend.example.invalid" in result.stderr


def test_snapshot_bootstrap_rejects_non_foundation_live47_lane() -> None:
    result = subprocess.run(
        [
            str(LAUNCHER),
            "--dry-run",
            "--no-install",
            "--profile",
            "live47",
            "--snapshot-bootstrap",
            "--snapshot-session-id",
            "pi-staged-test",
            "--session",
            "/tmp/not-opened-during-dry-run.jsonl",
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 2
    assert "requires --live62" in result.stderr
    assert "all-69-qualified checkpoint foundation" in result.stderr


def test_modern_explicit_snapshot_uses_pinned_replay_only_contract() -> None:
    launcher = LAUNCHER.read_text()

    assert (
        "snapshot_contract_auto == 1 || 10#$snapshot_replay_prefix_tokens < "
        "10#$snapshot_tokens" in launcher
    )
    assert "elif ((snapshot_exit_flush == 1)); then" in launcher
    assert "already computes it" in launcher
    assert "never issues a duplicate GPU prefill request" in launcher
    assert "elif ((snapshot_contract_auto == 1 && snapshot_active_pointer == 0)); then" in launcher
    assert "fixed-slot snapshot %s enabled" in launcher
    assert "reject_active_pointer_branch_alias" in launcher
    assert "explicit snapshot branch aliases an active production chat" in launcher
    assert launcher.index("select_snapshot_contract_for_session\n") < launcher.index(
        "reject_active_pointer_branch_alias\n"
    )
    assert '"QWEN_PI_FIXED_SLOT_MANIFEST_SHA256=$snapshot_manifest_sha256"' in launcher
    assert '"QWEN_PI_FIXED_SLOT_RESUME_PREFIX_TOKENS=$snapshot_resume_prefix_tokens"' in launcher
    assert "Legacy heads" in launcher


def test_active_pointer_turns_publish_and_adopt_deep_heads_in_the_background() -> None:
    launcher = LAUNCHER.read_text(encoding="utf-8")

    for required in (
        'SNAPSHOT_BACKGROUND_PUBLISHER="$project_root/scripts/qwen-snapshot-background-publisher"',
        "QWEN_PI_FIXED_SLOT_BACKGROUND_RUN_ID",
        "start_snapshot_background_publisher",
        "publisher-ready.json",
        "snapshot-background-publisher-ready:v1",
        "wait_snapshot_background_publisher",
        'snapshot_background_log="$snapshot_exit_flush_root/background-publisher-',
        '"${repost_arguments[@]}" >>"$snapshot_background_log" 2>&1 &',
        "snapshot background publisher log has an unsafe identity",
        "background snapshot publication stopped after backend health loss",
        "backend_health_lost == 0",
        "latest %s-token prompt was already sealed and deep-verified in the background",
        ".deep_evidence.all_groups_verified == true",
        ".deep_evidence.total_groups == 69",
    ):
        assert required in launcher
    start_call = launcher.rindex("start_snapshot_background_publisher\n")
    wait_call = launcher.rindex("wait_snapshot_background_publisher\n")
    assert launcher.index("pi_start=$(awk") < start_call
    assert start_call < launcher.index('set +e\nwait "$pi_pid"', start_call)
    assert wait_call < launcher.index("flush_latest_snapshot_head\nelif", wait_call)


def test_snapshot_mode_truth_table_checkpoints_active_pointer_turns_inline() -> None:
    launcher = LAUNCHER.read_text(encoding="utf-8")
    start = launcher.index("\tsnapshot_pi_mode=resume\n")
    end = launcher.index("\tpi_environment+=(\n", start)
    mode_fragment = launcher[start:end]
    cases = (
        (0, 1, 1, 1, "resume_checkpoint"),
        (0, 1, 0, 0, "resume_checkpoint"),
        (0, 0, 0, 0, "resume"),
        (1, 1, 1, 1, "capture_checkpoint"),
    )

    for capture, automatic, active_pointer, exit_flush, expected in cases:
        program = (
            "set -euo pipefail\n"
            f"snapshot_capture={capture}\n"
            f"snapshot_contract_auto={automatic}\n"
            f"snapshot_active_pointer={active_pointer}\n"
            f"snapshot_exit_flush={exit_flush}\n"
            f"{mode_fragment}"
            'printf "%s\\n" "$snapshot_pi_mode"\n'
        )
        result = subprocess.run(
            ["bash", "-c", program],
            check=False,
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == expected


def test_live62_default_resolves_reuse_or_start_after_local_safety_gates() -> None:
    launcher = LAUNCHER.read_text(encoding="utf-8")
    policy = "Resolve the public live62 command's reuse-or-start policy"

    assert "reuse_existing_explicit=0" in launcher
    assert "live62_auto_backend=0" in launcher
    assert "live62 backend detected; attaching after full authentication" in launcher
    assert "live62 backend absent; starting the exact sealed backend" in launcher
    assert "An explicit --reuse-existing remains attach-only" in launcher
    assert "authenticated new owned live62 backend; a clean Pi exit may leave it" in launcher
    assert "snapshot_capture == 0 || snapshot_capture_authenticated == 1" in launcher
    assert "compaction_handoff_prepared == 0 && pi_status == 0" in launcher
    assert launcher.index("reject_active_pointer_branch_alias\n") < launcher.index(policy)
    assert launcher.index("prepare_snapshot_exit_flush\n") < launcher.index(policy)
    assert launcher.index(policy) < launcher.index("printf 'checking %s...")


def test_explicit_snapshot_cannot_alias_an_active_pointer_branch(tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir(mode=0o700)
    transcript = tmp_path / ("2026-09-01T00-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl")
    transcript.write_text(
        "".join(
            json.dumps(record, separators=(",", ":")) + "\n"
            for record in (
                {
                    "type": "session",
                    "id": "11111111-2222-3333-4444-555555555555",
                },
                {"type": "message", "message": {"usage": {"input": 186_294}}},
            )
        ),
        encoding="utf-8",
    )
    pointer_root = home / ".local/state/qwen-r9700/pi-remote/active-chats"
    pointer_root.mkdir(parents=True, mode=0o700)
    pointer_root.chmod(0o700)
    pointer = pointer_root / "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json"
    pointer.write_text(
        json.dumps(
            {
                "schema": "urn:qwen-r9700:active-chat-pointer:v1",
                "snapshot": {"session_id": "production-owner", "branch": "main"},
            },
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )
    pointer.chmod(0o600)

    result = _launcher(
        home,
        "--live62",
        "--snapshot-session-id",
        "production-owner",
        "--snapshot-branch",
        "main",
        "--snapshot-manifest-sha256",
        "a" * 64,
        "--snapshot-prompt-abi",
        "searchtool-v1",
        "--session",
        str(transcript),
    )

    assert result.returncode == 2
    assert "explicit snapshot branch aliases an active production chat" in result.stderr
    assert "checking pi-user@backend.example.invalid" not in result.stderr
