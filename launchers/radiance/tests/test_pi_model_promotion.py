import hashlib
import json
import subprocess
import sys
from copy import deepcopy
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CHECK = ROOT / "tools/check_pi_model_promotion.py"


def write_json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture
def synthetic_receipts(tmp_path):
    def digest(name):
        return hashlib.sha256(name.encode()).hexdigest()

    pair = {
        "model": "synthetic-model", "release": "synthetic-build", "profile": "desktop",
        "provider": "test-provider", "device": "synthetic-device", "driver": "synthetic-driver",
        "context_window": 8192, "max_output_tokens": 1000, "input": ["text", "image"],
        "hashes": {name: digest(name) for name in ("radiance", "libr4d.so", "qwen4exp_fp8.so", "radiance.yaml")},
        **{name: digest(name) for name in (
            "profile_sha256", "sdk_sha256", "dependency_manifest_sha256", "image",
            "service_unit_sha256", "patch_stack_sha256", "weights_sha256",
            "tokenizer_sha256", "chat_template_sha256", "snapshot_abi_sha256",
        )},
    }
    candidate = {
        "schema": "urn:coherence:native-promotion-candidate:v1",
        "pair": pair, "recorded_at": "2026-12-07T10:00:00Z",
        "performance_budgets": {
            "first_output_ms": 200, "cold_prefill_tps": 100, "decode_tps": 50,
            "tool_return_ms": 200, "handoff_ms": 100, "peak_vram_bytes": 2000,
        },
        "stock_reference_sha256": digest("stock"),
        "arithmetic_max_abs_error": 0.02, "max_rate_regression": 0.05,
    }
    candidate_path, cpu_path, hardware_path = (tmp_path / name for name in ("candidate.json", "cpu.json", "hardware.json"))
    candidate_hash = write_json(candidate_path, candidate)
    artifact = tmp_path / "synthetic.log"
    artifact.write_text("Synthetic receipt validation fixture. No compute or hardware results.", encoding="utf-8")
    check = {"status": "pass"}
    common = {
        "schema": "urn:coherence:native-promotion-evidence:v1", "candidate_sha256": candidate_hash,
        "pair": pair, "observed_at": "2026-12-07T11:00:00Z",
    }
    cpu = {
        **common, "kind": "cpu", "run_id": "a" * 32, "native_test_mode": "cpu", "cpu_native_build_sha256": digest("host-only"),
        "assertions": {name: check.copy() for name in (
            "install-and-model-contract", "durability-and-compaction", "tools-and-transports",
            "streaming-and-cancellation", "scheduler-and-admission", "preview-and-recovery",
            "physical-pty", "physical-vte", "coordinated-rollback",
        )},
        "pty": {"columns": 106, "rows": 24,
                **{name: {"typing_ms": [15, 16, 17], "escape_ms": [32, 34, 36]}
                   for name in ("128_kib", "256_kib")}},
    }
    workloads = {name: digest(name) for name in ("ordinary", "assistant-heavy", "tool-heavy", "media-bearing")}
    hardware = {
        **common, "kind": "hardware", "run_id": "b" * 32, "workloads": workloads,
        "assertions": {name: check.copy() for name in (
            "native-serving-path", "priority-and-cancellation", "compaction-continuity",
            "cold-and-warm-continuation", "disk-restore", "near-limit-termination",
            "disk-namespace-compatibility", "stock-arithmetic", "paired-performance", "vision-and-retained-media",
            "long-tool-residency",
        )},
        "native_qualification": {
            "passed": 87, "total": 87, "failed_checks": [],
            "cases": {"text": 11, "tool": 11, "thinking": 18, "budget": 16, "long": 31},
            "native_artifacts_sha256": {
                "/opt/radiance/bin/radiance": pair["hashes"]["radiance"],
                "/opt/radiance/share/radiance/kernels/libr4d.so": pair["hashes"]["libr4d.so"],
                "/opt/radiance/share/radiance/architectures/qwen4exp_fp8.so": pair["hashes"]["qwen4exp_fp8.so"],
            },
            "disk_and_response_end": {
                name: {"input": 100, "cached": cached, "output": 4, "disk_reads": reads}
                for name, cached, reads in (("cold_third", 0, 0), ("disk", 77, 3), ("ram", 80, 0), ("third", 80, 0))
            },
        },
        "disk_restore_control": {
            "before_restart": "1" * 32, "after_restart": "2" * 32,
            "cold_control_invocation": "3" * 32,
            "observed_serving": {boot * 32: {
                "serving_config_sha256": pair["hashes"]["radiance.yaml"],
                **{key: pair[key] for key in ("weights_sha256", "tokenizer_sha256", "chat_template_sha256", "snapshot_abi_sha256")},
            } for boot in "123"},
            "restored_prompt_sha256": digest("prompt"), "cold_prompt_sha256": digest("prompt"),
            "restored_reply_ids_sha256": digest("tokens"), "cold_reply_ids_sha256": digest("tokens"),
            "restored_finish": "stop", "cold_finish": "stop",
        },
        "resident_tool_seconds": 310,
        "measurements": {name: {
            "first_output_ms": [100, 101, 102], "cold_prefill_tps": [125, 130, 135],
            "decode_tps": [70, 71, 72], "tool_return_ms": [45, 46, 47],
            "handoff_ms": [52, 54, 56], "peak_vram_bytes": [1000, 1020, 1040],
        } for name in workloads},
        "stock_control": {
            "reference_sha256": candidate["stock_reference_sha256"], "weights_sha256": pair["weights_sha256"],
            "workloads": workloads, "arithmetic": {"comparisons": 32, "max_abs_error": 0.01},
            "measurements": {name: {"cold_prefill_tps": [130, 134, 138], "decode_tps": [72, 73, 74]}
                             for name in workloads},
        },
    }
    return candidate_path, cpu_path, hardware_path, cpu, hardware, artifact


def write_receipt(path, receipt):
    raw_path = path.with_name("synthetic.log")
    raw = {"path": raw_path.name, "sha256": hashlib.sha256(raw_path.read_bytes()).hexdigest()}
    observation_fields = {
        "physical-pty": ("pty", "cpu_native_build_sha256"),
        "disk-restore": ("native_qualification", "disk_restore_control"),
        "long-tool-residency": ("resident_tool_seconds",),
        "paired-performance": ("workloads", "measurements", "stock_control"),
    }
    collected = {
        key: {**assertion, "raw_evidence": [raw],
              "observations": {field: receipt[field] for field in observation_fields.get(key, ())}}
        for key, assertion in receipt["assertions"].items()
    }
    record = {
        **{key: receipt[key] for key in ("pair", "kind", "run_id", "candidate_sha256")},
        "schema": "urn:coherence:native-promotion-assertions:v1", "assertions": collected,
    }
    evidence_path = path.with_suffix(".observations.json")
    evidence = {"path": evidence_path.name, "sha256": write_json(evidence_path, record)}
    body = deepcopy(receipt)
    for assertion in body["assertions"].values():
        assertion["evidence"] = evidence
    write_json(path, body)


def run_cli(candidate, *args):
    result = subprocess.run([sys.executable, str(CHECK), "--candidate", str(candidate), *map(str, args)],
                            text=True, capture_output=True, check=False)
    assert not result.stderr
    return result.returncode, json.loads(result.stdout)


def test_cpu_evidence_does_not_promote_candidate(synthetic_receipts):
    candidate, cpu_path, hardware_path, cpu, hardware, _ = synthetic_receipts
    write_receipt(cpu_path, cpu)
    write_receipt(hardware_path, hardware)
    code, result = run_cli(candidate, "--cpu", cpu_path)
    assert code == 1
    assert result["status"] == "cpu-qualified"
    assert result["hardware"] == {"qualified": False, "error": "hardware receipt is missing"}
    assert run_cli(candidate, "--cpu", cpu_path, "--require", "cpu")[0] == 0
    assert run_cli(candidate, "--hardware", hardware_path)[0] == 1
    code, result = run_cli(candidate, "--cpu", cpu_path, "--hardware", hardware_path)
    assert code == 0
    assert result["status"] == "hardware-qualified"


@pytest.mark.parametrize(
    ("path", "bad", "message"),
    [
        (("pair", "profile_sha256"), "b" * 64, "observed build, profile"),
        (("pair", "model"), "other-model", "observed build, profile"),
        (("pair", "driver"), "other-driver", "observed build, profile"),
        (("pair", "hashes", "libr4d.so"), "b" * 64, "observed build, profile"),
        (("candidate_sha256",), "b" * 64, "different candidate manifest"),
        (("observed_at",), "2026-12-07T09:00:00Z", "predates"),
        (("assertions", "disk-restore", "status"), "skip", "did not pass"),
        (("native_qualification", "passed"), 4, "failed or missing checks"),
        (("native_qualification", "cases", "text"), 10, "case coverage"),
        (("native_qualification", "disk_and_response_end", "disk", "disk_reads"), 0, "did not measure disk"),
        (("native_qualification", "disk_and_response_end", "cold_third", "cached"), 1, "used an existing cache"),
        (("disk_restore_control", "after_restart"), "1" * 32, "fresh worker invocation"),
        (("disk_restore_control", "cold_reply_ids_sha256"), "b" * 64, "differs from the independent cold control"),
        (("disk_restore_control", "observed_serving", "2" * 32, "serving_config_sha256"), "b" * 64, "candidate config"),
        (("disk_restore_control", "observed_serving", "3" * 32, "tokenizer_sha256"), "b" * 64, "candidate config"),
        (("resident_tool_seconds",), 300, "over five minutes"),
        (("measurements", "ordinary", "first_output_ms"), [100, 100, 201], "misses the candidate"),
        (("measurements", "ordinary", "decode_tps"), [70, 71], "at least three"),
        (("measurements", "ordinary", "cold_prefill_tps"), [110, 110, 110], "regresses against"),
        (("stock_control", "arithmetic", "max_abs_error"), 0.021, "error tolerance"),
    ],
)
def test_hardware_receipt_must_show_the_exact_pair_and_pass_each_gate(synthetic_receipts, path, bad, message):
    candidate, cpu_path, hardware_path, cpu, hardware, _ = synthetic_receipts
    write_receipt(cpu_path, cpu)
    field = hardware
    for key in path[:-1]:
        field = field[key]
    field[path[-1]] = bad
    write_receipt(hardware_path, hardware)
    code, result = run_cli(candidate, "--cpu", cpu_path, "--hardware", hardware_path)
    assert code == 1
    assert result["status"] == "cpu-qualified"
    assert message in result["hardware"]["error"]


def test_raw_evidence_hash_is_checked(synthetic_receipts):
    candidate, cpu_path, _, cpu, _, artifact = synthetic_receipts
    write_receipt(cpu_path, cpu)
    artifact.write_text("edited after collecting the receipt", encoding="utf-8")
    code, result = run_cli(candidate, "--cpu", cpu_path, "--require", "cpu")
    assert code == 1
    assert result["status"] == "ineligible"
    assert "evidence hash mismatch" in result["cpu"]["error"]


def test_hashed_collector_artifact_must_belong_to_the_same_run(synthetic_receipts):
    candidate, cpu_path, hardware_path, cpu, hardware, _ = synthetic_receipts
    write_receipt(cpu_path, cpu)
    write_receipt(hardware_path, hardware)
    evidence_path = hardware_path.with_suffix(".observations.json")
    record = json.loads(evidence_path.read_bytes())
    record["run_id"] = "c" * 32
    replacement_hash = write_json(evidence_path, record)
    receipt = json.loads(hardware_path.read_bytes())
    for assertion in receipt["assertions"].values():
        assertion["evidence"]["sha256"] = replacement_hash
    write_json(hardware_path, receipt)
    code, result = run_cli(candidate, "--cpu", cpu_path, "--hardware", hardware_path)
    assert code == 1
    assert "different build, profile or run" in result["hardware"]["error"]


def test_numeric_claim_must_match_the_collector_observation(synthetic_receipts):
    candidate, cpu_path, hardware_path, cpu, hardware, _ = synthetic_receipts
    write_receipt(cpu_path, cpu)
    write_receipt(hardware_path, hardware)
    receipt = json.loads(hardware_path.read_bytes())
    receipt["resident_tool_seconds"] += 10
    write_json(hardware_path, receipt)
    code, result = run_cli(candidate, "--cpu", cpu_path, "--hardware", hardware_path)
    assert code == 1
    assert "observations differ from collector evidence" in result["hardware"]["error"]


def test_even_sized_stock_samples_use_the_conventional_median(synthetic_receipts):
    candidate, cpu_path, hardware_path, cpu, hardware, _ = synthetic_receipts
    write_receipt(cpu_path, cpu)
    hardware["measurements"]["ordinary"]["cold_prefill_tps"] = [130, 130, 145, 145]
    hardware["stock_control"]["measurements"]["ordinary"]["cold_prefill_tps"] = [100, 100, 200, 200]
    write_receipt(hardware_path, hardware)
    code, result = run_cli(candidate, "--cpu", cpu_path, "--hardware", hardware_path)
    assert code == 1
    assert "regresses against the matched stock control" in result["hardware"]["error"]


def test_pty_sample_budget_is_checked(synthetic_receipts):
    candidate, cpu_path, _, cpu, _, _ = synthetic_receipts
    cpu["pty"]["256_kib"]["escape_ms"][-1] = 51
    write_receipt(cpu_path, cpu)
    code, result = run_cli(candidate, "--cpu", cpu_path, "--require", "cpu")
    assert code == 1
    assert result["status"] == "ineligible"
    assert "256_kib PTY escape_ms" in result["cpu"]["error"]


def test_pty_and_vte_are_separate_assertions(synthetic_receipts):
    candidate, cpu_path, _, cpu, _, _ = synthetic_receipts
    del cpu["assertions"]["physical-vte"]
    write_receipt(cpu_path, cpu)
    code, result = run_cli(candidate, "--cpu", cpu_path, "--require", "cpu")
    assert code == 1
    assert result["status"] == "ineligible"
    assert "physical-vte" in result["cpu"]["error"]


def test_vision_profiles_require_the_retained_media_workload(synthetic_receipts):
    candidate, cpu_path, hardware_path, cpu, hardware, _ = synthetic_receipts
    write_receipt(cpu_path, cpu)
    del hardware["workloads"]["media-bearing"]
    write_receipt(hardware_path, hardware)
    code, result = run_cli(candidate, "--cpu", cpu_path, "--hardware", hardware_path)
    assert code == 1
    assert result["status"] == "cpu-qualified"
    assert "representative workload identities" in result["hardware"]["error"]


def test_historical_receipt_cannot_authorize_a_new_promotion(synthetic_receipts):
    candidate, cpu_path, historical_path, cpu, _, _ = synthetic_receipts
    write_receipt(cpu_path, cpu)
    write_json(historical_path, {
        "desktop_pi_release": cpu["pair"]["profile_sha256"],
        "model": cpu["pair"]["model"], "release": cpu["pair"]["release"],
        "hashes": cpu["pair"]["hashes"], "verification": {"cpu_suites_passed": ["front_test"]},
    })
    code, result = run_cli(candidate, "--cpu", cpu_path, "--hardware", historical_path)
    assert code == 1
    assert result["status"] == "cpu-qualified"
    assert "unrecognized hardware evidence schema" in result["hardware"]["error"]
