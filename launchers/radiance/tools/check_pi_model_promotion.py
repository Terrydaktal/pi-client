"""Validate local CPU and hardware evidence for promotion of an exact native Pi model pair."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
from datetime import datetime
from pathlib import Path
from statistics import median

CANDIDATE_SCHEMA = "urn:coherence:native-promotion-candidate:v1"
EVIDENCE_SCHEMA = "urn:coherence:native-promotion-evidence:v1"
ASSERTION_SCHEMA = "urn:coherence:native-promotion-assertions:v1"
REPORT_SCHEMA = "urn:coherence:native-promotion-report:v1"
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
INVOCATION = re.compile(r"[0-9a-f]{32}\Z")
CPU_CHECKS = {
    "install-and-model-contract", "durability-and-compaction", "tools-and-transports",
    "streaming-and-cancellation", "scheduler-and-admission", "preview-and-recovery",
    "physical-pty", "physical-vte", "coordinated-rollback",
}
HARDWARE_CHECKS = {
    "native-serving-path", "priority-and-cancellation", "compaction-continuity",
    "cold-and-warm-continuation", "disk-restore", "near-limit-termination",
    "disk-namespace-compatibility", "stock-arithmetic", "paired-performance", "long-tool-residency",
}
OBSERVATIONS = {
    "physical-pty": ("pty", "cpu_native_build_sha256"),
    "disk-restore": ("native_qualification", "disk_restore_control"),
    "long-tool-residency": ("resident_tool_seconds",),
    "paired-performance": ("workloads", "measurements", "stock_control"),
}
MINIMUM_NATIVE_CASES = {"text": 11, "tool": 11, "thinking": 18, "budget": 16, "long": 31}
WORKLOADS = {"ordinary", "assistant-heavy", "tool-heavy"}
RATE_METRICS = {"cold_prefill_tps", "decode_tps"}
PERFORMANCE_METRICS = RATE_METRICS | {"first_output_ms", "tool_return_ms", "handoff_ms", "peak_vram_bytes"}
NATIVE_ARTIFACTS = {
    "radiance": "/opt/radiance/bin/radiance",
    "libr4d.so": "/opt/radiance/share/radiance/kernels/libr4d.so",
    "qwen4exp_fp8.so": "/opt/radiance/share/radiance/architectures/qwen4exp_fp8.so",
}
DIGEST_FIELDS = {
    "profile_sha256", "sdk_sha256", "dependency_manifest_sha256", "image",
    "service_unit_sha256", "patch_stack_sha256", "weights_sha256",
    "tokenizer_sha256", "chat_template_sha256", "snapshot_abi_sha256",
}
IDENTITY_FIELDS = {
    "model", "release", "profile", "provider", "device", "driver", "hashes",
    "context_window", "max_output_tokens", "input",
} | DIGEST_FIELDS


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_object(path):
    require(path.is_file(), f"receipt is missing or is not a regular file: {path}")
    with path.open("rb") as stream:
        data = stream.read(2 * 1024 * 1024 + 1)
    require(len(data) <= 2 * 1024 * 1024, "JSON document exceeds 2 MiB")

    def unique_keys(pairs):
        fields = dict(pairs)
        require(len(fields) == len(pairs), "duplicate JSON key")
        return fields

    value = json.loads(data, object_pairs_hook=unique_keys)
    require(isinstance(value, dict), "expected a JSON object")
    return value, hashlib.sha256(data).hexdigest()


def count(value):
    return type(value) is int and value >= 0


def positive(value):
    return type(value) in (int, float) and 0 < value <= 2**53


def nonnegative(value):
    return type(value) in (int, float) and 0 <= value <= 2**53


def identifier(value):
    return isinstance(value, str) and 0 < len(value) <= 256 and value.isascii() and value.isprintable()


def digest(value):
    return isinstance(value, str) and SHA256.fullmatch(value) is not None


def same_json(left, right):
    return json.dumps(left, sort_keys=True) == json.dumps(right, sort_keys=True)


def timestamp(value):
    require(isinstance(value, str), "expected a UTC timestamp")
    result = datetime.fromisoformat(value)
    require(result.tzinfo is not None and result.utcoffset().total_seconds() == 0, "expected a UTC timestamp")
    return result


def load_candidate(path):
    value, sha256 = read_object(path)
    require(value.get("schema") == CANDIDATE_SCHEMA, "unrecognized candidate schema")
    pair = value["pair"]
    require(isinstance(pair, dict) and set(pair) == IDENTITY_FIELDS, "incomplete candidate identity")
    require(all(digest(pair[field]) for field in DIGEST_FIELDS), "invalid identity digest")
    require(all(identifier(pair[field]) for field in ("model", "release", "provider", "device", "driver")),
            "invalid model, release, provider or hardware identity")
    require(pair["profile"] in ("desktop", "opsec"), "unknown Pi profile")
    require(count(pair["context_window"]) and count(pair["max_output_tokens"]) and
            0 < pair["max_output_tokens"] <= pair["context_window"], "invalid model token limits")
    require(pair["input"] in (["text"], ["text", "image"]), "invalid model input modalities")
    hashes = pair["hashes"]
    require(isinstance(hashes, dict) and set(hashes) == NATIVE_ARTIFACTS.keys() | {"radiance.yaml"} and
            all(map(digest, hashes.values())), "incomplete native artifact hashes")
    budgets = value["performance_budgets"]
    require(isinstance(budgets, dict) and budgets.keys() == PERFORMANCE_METRICS and
            all(map(positive, budgets.values())), "incomplete performance budgets")
    require(digest(value.get("stock_reference_sha256")), "missing stock reference digest")
    require(nonnegative(value.get("arithmetic_max_abs_error")), "missing arithmetic error tolerance")
    require(nonnegative(value.get("max_rate_regression")) and value["max_rate_regression"] < 1,
            "maximum rate regression must be a fraction below one")
    timestamp(value["recorded_at"])
    return value, sha256


def evidence_file(root, reference, name):
    require(isinstance(reference, dict) and digest(reference.get("sha256")), f"{name} lacks evidence")
    relative = reference.get("path")
    require(identifier(relative) and not Path(relative).is_absolute(), f"invalid evidence path for {name}")
    artifact = (root / relative).resolve(strict=True)
    require(artifact.is_relative_to(root) and artifact.is_file(), f"evidence is outside the receipt directory: {name}")
    return artifact, reference["sha256"]


def check_evidence(path, receipt, required):
    assertions = receipt["assertions"]
    require(isinstance(assertions, dict), "missing assertions")
    missing = sorted(required - assertions.keys())
    require(not missing, f"missing assertions: {', '.join(missing)}")
    root = path.resolve().parent
    records, raw_hashes = {}, {}
    for name in sorted(required):
        check = assertions.get(name)
        require(isinstance(check, dict) and check.get("status") == "pass", f"assertion {name} did not pass")
        path, expected = evidence_file(root, check.get("evidence"), name)
        if path not in records:
            records[path] = read_object(path)
        record, actual = records[path]
        require(actual == expected, f"evidence hash mismatch for {name}")
        require(record.get("schema") == ASSERTION_SCHEMA and
                all(same_json(record.get(key), receipt[key]) for key in ("kind", "candidate_sha256", "pair", "run_id")),
                f"assertion evidence targets a different build, profile or run: {name}")
        assertion = record["assertions"].get(name)
        require(isinstance(assertion, dict) and assertion.get("status") == "pass", f"collector did not pass {name}")
        raw = assertion.get("raw_evidence")
        require(isinstance(raw, list) and raw, f"missing raw evidence for {name}")
        for reference in raw:
            artifact, expected = evidence_file(root, reference, name)
            if artifact not in raw_hashes:
                with artifact.open("rb") as stream:
                    raw_hashes[artifact] = hashlib.file_digest(stream, "sha256").hexdigest()
            require(raw_hashes[artifact] == expected, f"raw evidence hash mismatch for {name}")
        measurements = assertion.get("observations", {})
        require(all(same_json(measurements.get(key), receipt[key]) for key in OBSERVATIONS.get(name, ())),
                f"receipt observations differ from collector evidence for {name}")


def percentile(samples, percentile):
    require(isinstance(samples, list) and len(samples) >= 3 and all(map(positive, samples)),
            "expected at least three positive measurement samples")
    return sorted(samples)[math.ceil(len(samples) * percentile) - 1]


def verify_cpu(receipt):
    require(receipt.get("native_test_mode") == "cpu", "missing CPU-only build scope")
    require(digest(receipt.get("cpu_native_build_sha256")), "missing CPU native build digest")
    latency = receipt["pty"]
    require(latency.get("columns") == 106 and latency.get("rows") == 24, "wrong PTY geometry for latency gate")
    for size in ("128_kib", "256_kib"):
        trials = latency[size]
        for metric, limit in (("typing_ms", 25), ("escape_ms", 50)):
            actual = percentile(trials[metric], .95)
            require(actual <= limit, f"{size} PTY {metric} p95 of {actual:g} exceeds {limit} ms")


def verify_native_qualification(report, expected_hashes):
    expected = {target: expected_hashes[name] for name, target in NATIVE_ARTIFACTS.items()}
    require(report.get("native_artifacts_sha256") == expected, "native qualification belongs to another worker build")
    cases = report["cases"]
    require(isinstance(cases, dict) and all(count(value) and value > 0 for value in cases.values()) and
            all(cases.get(name, 0) >= minimum for name, minimum in MINIMUM_NATIVE_CASES.items()),
            "native qualification case coverage is incomplete")
    total = sum(cases.values())
    require(count(report.get("passed")) and count(report.get("total")) and
            report["passed"] == report["total"] == total and report.get("failed_checks") == [],
            "native qualification has failed or missing checks")

    observations = report["disk_and_response_end"]
    for name in ("third", "disk", "ram", "cold_third"):
        row = observations[name]
        require(all(count(row.get(key)) for key in ("input", "cached", "output", "disk_reads")) and
                row["input"] > row["cached"] and row["output"] > 0, f"invalid native {name} token counts")
    require(observations["cold_third"]["cached"] == observations["cold_third"]["disk_reads"] == 0,
            "native cold control used an existing cache")
    require(observations["disk"]["disk_reads"] > 0 and observations["disk"]["cached"] > 0 and
            observations["third"]["cached"] > 0 and observations["ram"]["cached"] > 0,
            "native qualification did not measure disk and warm reuse")
    require(all(observations["disk"][field] == observations["cold_third"][field] for field in ("input", "output")),
            "restored and cold control token counts differ")


def verify_hardware(receipt, candidate):
    pair = candidate["pair"]
    required = WORKLOADS | ({"media-bearing"} if "image" in pair["input"] else set())
    workloads = receipt["workloads"]
    require(isinstance(workloads, dict) and required <= workloads.keys() and
            all(digest(workloads[name]) for name in required), "representative workload identities are incomplete")
    require(len({workloads[name] for name in required}) == len(required), "workload histories must have distinct identities")
    native = receipt["native_qualification"]
    verify_native_qualification(native, pair["hashes"])
    disk = receipt["disk_restore_control"]
    invocations = [disk[key] for key in ("before_restart", "after_restart", "cold_control_invocation")]
    require(all(isinstance(value, str) and INVOCATION.fullmatch(value) for value in invocations) and
            len(set(invocations)) == 3, "disk restore requires a fresh worker invocation and independent cold control")
    serving_identity = {
        "serving_config_sha256": pair["hashes"]["radiance.yaml"],
        **{key: pair[key] for key in ("weights_sha256", "tokenizer_sha256", "chat_template_sha256", "snapshot_abi_sha256")},
    }
    require(same_json(disk.get("observed_serving"), {invocation: serving_identity for invocation in invocations}),
            "disk control invocations do not match the candidate config, model and snapshot identity")
    require(digest(disk.get("restored_prompt_sha256")) and disk["restored_prompt_sha256"] == disk["cold_prompt_sha256"] and
            digest(disk.get("restored_reply_ids_sha256")) and disk["restored_reply_ids_sha256"] == disk["cold_reply_ids_sha256"] and
            disk.get("restored_finish") in ("stop", "length") and disk["restored_finish"] == disk["cold_finish"],
            "disk restore differs from the independent cold control")
    require(positive(receipt.get("resident_tool_seconds")) and receipt["resident_tool_seconds"] > 300,
            "model residency through a tool lasting over five minutes was not measured")

    stock = receipt["stock_control"]
    require(stock.get("reference_sha256") == candidate["stock_reference_sha256"] and
            stock.get("workloads") == workloads and stock.get("weights_sha256") == pair["weights_sha256"],
            "stock control does not identify the pinned reference and matched workloads")
    arithmetic = stock["arithmetic"]
    require(count(arithmetic.get("comparisons")) and arithmetic["comparisons"] > 0 and
            nonnegative(arithmetic.get("max_abs_error")) and
            arithmetic["max_abs_error"] <= candidate["arithmetic_max_abs_error"],
            "stock arithmetic comparison is missing or exceeds the candidate's error tolerance")
    for workload in sorted(required):
        measured_samples = receipt["measurements"][workload]
        reference_samples = stock["measurements"][workload]
        for metric in sorted(PERFORMANCE_METRICS):
            ceiling = metric not in RATE_METRICS
            measured = percentile(measured_samples[metric], .95 if ceiling else .05)
            budget = candidate["performance_budgets"][metric]
            require(measured <= budget if ceiling else measured >= budget,
                    f"{workload} {metric} misses the candidate's performance budget ({measured:g} measured, {budget:g} required)")
        for metric in sorted(RATE_METRICS):
            percentile(reference_samples[metric], .05)
            reference, actual = median(reference_samples[metric]), median(measured_samples[metric])
            require(actual >= reference * (1 - candidate["max_rate_regression"]),
                    f"{workload} {metric} regresses against the matched stock control")


def verify_receipt(path, kind, candidate, candidate_sha256):
    if path is None:
        return {"qualified": False, "error": f"{kind} receipt is missing"}
    try:
        receipt, _ = read_object(path)
        require(receipt.get("schema") == EVIDENCE_SCHEMA and receipt.get("kind") == kind,
                f"unrecognized {kind} evidence schema")
        require(receipt.get("candidate_sha256") == candidate_sha256, "receipt targets a different candidate manifest")
        require(same_json(receipt.get("pair"), candidate["pair"]), "receipt's observed build, profile, model or device differs")
        require(isinstance(receipt.get("run_id"), str) and INVOCATION.fullmatch(receipt["run_id"]), "missing qualification run ID")
        require(timestamp(receipt["observed_at"]) >= timestamp(candidate["recorded_at"]),
                "receipt predates the candidate and performance budgets")
        if kind == "cpu":
            checks = CPU_CHECKS | ({"opsec-provisioning"} if candidate["pair"]["profile"] == "opsec" else set())
            check_evidence(path, receipt, checks)
            verify_cpu(receipt)
        else:
            checks = HARDWARE_CHECKS | ({"vision-and-retained-media"} if "image" in candidate["pair"]["input"] else set())
            check_evidence(path, receipt, checks)
            verify_hardware(receipt, candidate)
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        return {"qualified": False, "error": str(error)}
    return {"qualified": True}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", required=True, type=Path)
    parser.add_argument("--cpu", type=Path, help="CPU evidence receipt")
    parser.add_argument("--hardware", type=Path, help="evidence receipt measured on the intended GPU")
    parser.add_argument("--require", choices=("cpu", "hardware"), default="hardware",
                        help="minimum qualifying stage (defaults to hardware)")
    args = parser.parse_args(argv)
    report = {"schema": REPORT_SCHEMA, "status": "ineligible"}
    try:
        candidate, sha256 = load_candidate(args.candidate)
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        report["error"] = str(error)
    else:
        report["candidate_sha256"] = sha256
        report["cpu"] = verify_receipt(args.cpu, "cpu", candidate, sha256)
        report["hardware"] = verify_receipt(args.hardware, "hardware", candidate, sha256)
        if report["cpu"]["qualified"]:
            report["status"] = "hardware-qualified" if report["hardware"]["qualified"] else "cpu-qualified"
    print(json.dumps(report, indent=2))
    statuses = ("cpu-qualified", "hardware-qualified") if args.require == "cpu" else ("hardware-qualified",)
    return int(report["status"] not in statuses)


if __name__ == "__main__":
    raise SystemExit(main())
