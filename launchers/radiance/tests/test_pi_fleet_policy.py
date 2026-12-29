import hashlib
import json
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import pi_fleet_profile as fleet

RUNTIME = Path("llm")
MANAGER = (ROOT / "src").resolve().parent
NATIVE = (ROOT / "llm/qwen4").resolve().parents[1]
LEGACY = (ROOT / "llm/qwen3.8").resolve().parents[1]
PI = Path("integrations/pi")
CANDIDATE = "candidate"
MODEL = "different-architecture-7b"
POLICY = {
    "ttl": "0s",
    "park": "unload",
    "coherence-chat-scheduling": True,
    "max-num-seqs": 1,
}


@pytest.fixture
def candidate_root(tmp_path):
    """Add another registered native backend alongside the shipped one."""
    pi = tmp_path / PI
    pi.mkdir(parents=True)
    registry = json.loads((ROOT / PI / "backend-lifecycle.json").read_text())
    original = registry["backends"]["qwen4"]
    candidate = {
        **original,
        "provider": "candidate-r9700",
        "model": MODEL,
        "modelFile": "models-candidate.json",
        "label": "Candidate",
        "unit": "candidate.service",
        "container": "candidate",
        "port": 8091,
        "localPort": 18091,
    }
    registry["backends"] = {
        "qwen38": registry["backends"]["qwen38"],
        "qwen4": original,
        CANDIDATE: candidate,
    }
    (pi / "backend-lifecycle.json").write_text(json.dumps(registry))
    shutil.copy(ROOT / PI / original["modelFile"], pi)
    models = json.loads((pi / original["modelFile"]).read_text())
    provider = models["providers"].pop(original["provider"])
    provider["baseUrl"] = "http://127.0.0.1:18091/v1"
    provider["models"][0]["id"] = MODEL
    models["providers"][candidate["provider"]] = provider
    (pi / candidate["modelFile"]).write_text(json.dumps(models))

    runtime = tmp_path / RUNTIME
    shipped = runtime / "qwen4"
    shipped.mkdir(parents=True)
    for name in ("model-settings.json", "radiance.yaml"):
        shutil.copy(ROOT / RUNTIME / "qwen4" / name, shipped)
    (runtime / "shared").mkdir()
    shutil.copy(ROOT / fleet.POLICY, runtime / "shared")
    model_dir = runtime / CANDIDATE
    model_dir.mkdir()
    settings = json.loads((shipped / "model-settings.json").read_text())
    settings["model"] = "/models/different-architecture.rad"
    settings["kv-resident"] = 8192
    for feature in (
        "draft-fixed-greedy",
        "checkpoint-draft-window-ram",
        "checkpoint-response-end",
    ):
        settings.pop(feature, None)
    (model_dir / "model-settings.json").write_text(json.dumps(settings))
    return tmp_path


def test_each_native_model_inherits_policy_and_keeps_its_own_settings(candidate_root):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    model = profile["models"][MODEL]
    for key, value in POLICY.items():
        assert profile["defaults"][key] == value
        assert type(profile["defaults"][key]) is type(value)
        assert key not in model
    assert model["model"] == "/models/different-architecture.rad"
    assert model["kv-resident"] == 8192
    assert "draft-fixed-greedy" not in model
    assert "checkpoint-draft-window-ram" not in model
    assert "checkpoint-response-end" not in model
    assert profile["server"]["port"] == 8091
    fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("ttl", "10m"),
        ("ttl", "0s"),
        ("park", "ram"),
        ("max-num-seqs", 1),
        ("coherence-chat-scheduling", False),
        ("defaults", {"ttl": "1s"}),
        ("unrecognised-knob", True),
    ],
)
def test_model_settings_cannot_declare_fleet_policy(candidate_root, key, value):
    path = candidate_root / RUNTIME / CANDIDATE / "model-settings.json"
    settings = json.loads(path.read_text())
    settings[key] = value
    path.write_text(json.dumps(settings))
    with pytest.raises(ValueError, match=key):
        fleet.render_profile(candidate_root, CANDIDATE)


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("ttl", "30s"),
        ("park", "ram"),
        ("coherence-chat-scheduling", False),
        ("max-num-seqs", 2),
    ],
)
def test_model_override_beats_valid_yaml_defaults_and_fails_verification(
    candidate_root, key, value
):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    profile.setdefault("defaults", {}).update(POLICY)
    profile["models"][MODEL][key] = value
    with pytest.raises(ValueError, match=key):
        fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))


def test_equivalent_model_level_settings_verify(candidate_root):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    for key, value in POLICY.items():
        profile.get("defaults", {}).pop(key, None)
        profile["models"][MODEL][key] = value
    if not profile.get("defaults"):
        profile.pop("defaults", None)
    fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))


def test_missing_model_ttl_uses_effective_fleet_default(candidate_root):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    del profile["defaults"]["ttl"]
    fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))
    profile["defaults"]["ttl"] = "30s"
    with pytest.raises(ValueError, match="ttl"):
        fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))


def test_deployment_accepts_quoted_native_scheduling_value(candidate_root):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    profile["defaults"]["coherence-chat-scheduling"] = "true"
    fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))


@pytest.mark.parametrize("spelling", ["on", "True", "TRUE"])
def test_deployment_rejects_non_native_boolean_spelling(candidate_root, spelling):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    document = yaml.safe_dump(profile).replace(
        "coherence-chat-scheduling: true", f"coherence-chat-scheduling: {spelling}"
    )
    with pytest.raises(ValueError, match="coherence-chat-scheduling"):
        fleet.check_deployment(candidate_root, CANDIDATE, document)


def test_validator_checks_other_models_in_same_deployment(candidate_root):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    profile["models"]["resident-neighbour"] = {
        **profile["models"][MODEL],
        "model": "/models/neighbour.rad",
    }
    fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))
    profile["models"]["resident-neighbour"]["ttl"] = "45s"
    with pytest.raises(ValueError, match="ttl"):
        fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))


def test_deployment_must_name_the_selected_model(candidate_root):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    profile["models"]["other-checkpoint"] = profile["models"].pop(MODEL)
    with pytest.raises(ValueError, match=MODEL):
        fleet.check_deployment(candidate_root, CANDIDATE, yaml.safe_dump(profile))


def test_validator_rejects_duplicate_yaml_keys_even_when_last_value_is_correct(
    candidate_root,
):
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    profile["models"][MODEL]["ttl"] = "0s"
    document = yaml.safe_dump(profile).replace(
        "    ttl: 0s\n", "    ttl: 30s\n    ttl: 0s\n", 1
    )
    assert "    ttl: 30s\n    ttl: 0s\n" in document
    with pytest.raises(ValueError, match="(?i)duplicate"):
        fleet.check_deployment(candidate_root, CANDIDATE, document)


def test_all_profiles_check_includes_new_model_artifact(candidate_root):
    path = candidate_root / RUNTIME / CANDIDATE / "radiance.yaml"
    profile = fleet.render_profile(candidate_root, CANDIDATE)
    path.write_text(yaml.safe_dump(profile, sort_keys=False))
    fleet.check_profiles(candidate_root)
    profile["models"][MODEL]["ttl"] = "30s"
    path.write_text(yaml.safe_dump(profile, sort_keys=False))
    with pytest.raises(ValueError):
        fleet.check_profiles(candidate_root)


def test_cli_verifies_shipped_profiles_and_rendered_stdin(tmp_path):
    command = [sys.executable, str(ROOT / "tools/pi_fleet_profile.py")]
    subprocess.run([*command, "check"], cwd=tmp_path, check=True, timeout=10)
    rendered = subprocess.check_output(
        [*command, "render", "qwen4"], cwd=tmp_path, text=True, timeout=10
    )
    deployed = ROOT / RUNTIME / "qwen4/radiance.yaml"
    profile = yaml.safe_load(rendered)
    assert profile == yaml.safe_load(deployed.read_text())
    model = profile["models"]["qwen4-35b-a3b-uncensored"]
    assert model["draft-window"] == "adaptive"
    assert model["draft-fixed-greedy"] is True
    assert model["checkpoint-draft-window-ram"] is True
    assert model["checkpoint-response-end"] is True
    assert "draft-fixed-greedy" not in profile["defaults"]
    assert "checkpoint-draft-window-ram" not in profile["defaults"]
    assert "checkpoint-response-end" not in profile["defaults"]
    subprocess.run(
        [*command, "check", "qwen4", "-"],
        cwd=tmp_path,
        input=rendered,
        text=True,
        check=True,
        timeout=10,
    )
    changed = yaml.safe_load(rendered)
    model = next(iter(changed["models"].values()))
    model["coherence-chat-scheduling"] = False
    path = tmp_path / "override.yaml"
    path.write_text(yaml.safe_dump(changed))
    result = subprocess.run(
        [*command, "check", "qwen4", str(path)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode != 0
    assert "coherence-chat-scheduling" in result.stderr


def flag_values(args, names):
    for index, arg in enumerate(args):
        flag, inline, value = arg.partition("=")
        if flag in names:
            yield value if inline else args[index + 1]


def test_qwen4_unit_uses_the_verified_production_release_and_its_snapshot_tier():
    unit = ROOT / RUNTIME / "qwen4/qwen4-radiance.service"
    receipt = NATIVE / "benchmarks/results/qwen4-chat-traffic-20261217.json"
    traffic = json.loads(receipt.read_text())
    predecessor = json.loads((NATIVE / "benchmarks/results/qwen4-2101-live-20261217.json").read_text())
    production = json.loads((unit.parent / "qualification.json").read_text())
    profile = json.loads((ROOT / PI / "backend-lifecycle.json").read_text())
    assert profile["backends"]["qwen4"]["release"] == production["release"]
    services = json.loads((MANAGER / "benchmarks/results/radiance-services-20261214.json").read_text())
    import runpy

    render = runpy.run_path(str(MANAGER / "worker_layout.py"))["render_launch"]
    policy = json.loads((MANAGER / "configs/models.json").read_text())
    deployment = json.loads((MANAGER / "configs/radiance.json").read_text())["qwen4"]
    deployment["deployment_id"] = policy["deployment_ids"]["qwen4"]

    def installed(source):
        return render(source, deployment, policy["drive"], "radiance-native")

    release = production["qwen4_runtime"]
    service = production["qwen4_service"]
    assert Path(release).name == Path(service).name == production["release"]
    rendered = installed(unit.read_text())
    lines = rendered.replace("\\\n", " ").splitlines()
    assert f"WorkingDirectory={service}" in lines
    assert f"ExecStartPre={service}/check-card.sh" in lines
    assert any(line.startswith("ExecStartPre=") and line.endswith(f" {service}/radiance.yaml") for line in lines)
    assert "ExecStartPre=/usr/bin/sha256sum --strict --status -c %h/.local/share/aimgr/current/native.sha256" in lines
    (command,) = [
        line.removeprefix("ExecStart=")
        for line in lines
        if line.startswith("ExecStart=")
    ]
    args = shlex.split(command)
    assert (
        "docker.io/stilldeadcode/radiance@sha256:"
        "faa9d6fdc7cccf7dd180270893461c48e81061db1df3e2df60a49045daaf8f6a"
    ) in args
    volumes = list(flag_values(args, {"-v", "--volume"}))
    assert f"{release}/radiance:/opt/radiance/bin/radiance:ro" in volumes
    assert f"{service}/radiance.yaml:/etc/radiance.yaml:ro" in volumes
    plugins = "/opt/radiance/share/radiance"
    assert f"{release}/qwen4exp_fp8.so:{plugins}/architectures/qwen4exp_fp8.so:ro" in volumes
    assert f"{release}/libr4d.so:{plugins}/kernels/libr4d.so:ro" in volumes
    layout = json.loads((MANAGER / "benchmarks/results/radiance-llm-layout-20261214.json").read_text())
    tier = Path(production["tier_path"]).name.removeprefix("qwen4-snapshots-")
    assert layout["model_root"] == "/mnt/ai-nvme/llm/qwen/models"
    assert production["tier_path"] == installed(f"/mnt/ai-nvme/llm/qwen/snapshots/qwen4/{tier}")
    assert layout["tier_path"] == traffic["rollback_pool"]
    assert predecessor["rollback_pool"] == traffic["tier_path"]
    assert production["tier_path"] == installed(predecessor["tier_path"])
    assert production["tier_path"] != predecessor["rollback_pool"]
    assert f"{release}/libsqlite3.so.0:/usr/lib/x86_64-linux-gnu/libsqlite3.so.0:ro" in volumes
    assert f"{production['tier_path']}:/snapshots" in volumes
    env = dict(arg.split("=", 1) for arg in flag_values(args, {"-e", "--env"}))
    assert env["RAD_CHAT_STORE"] == "1"
    assert "RAD_CHAT_STORE_GIB" not in env and production["store_budget_gib"] is None
    assert "prefix-cache-disk-keep-free-gib: 24" in (unit.parent / "radiance.yaml").read_text()
    assert env["RADIANCE_QWEN4_CACHE_MATH"] == "split8"
    assert env["RADIANCE_QWEN4_SEALED_INPUT"] == "1"
    assert env["RADIANCE_QWEN4_PACE_DECODE_WRITEBACK"] == "1"
    reference = "/run/coherence-snapshot-reference"
    assert env["COHERENCE_RADIANCE_SNAPSHOT_REFERENCE"] == reference
    assert f"{release}/snapshot-reference:{reference}:ro" in volumes
    assert production["snapshot_reference_sha256"] == predecessor["hashes"]["radiance"]
    assert not any(name.startswith("RAD_Q4_") for name in env)
    assert f"{release}/plugin-root:{plugins}:ro" in volumes
    for kernel in ("libgeneric.so", "libref.so"):
        assert f"{release}/{kernel}:{plugins}/kernels/{kernel}:ro" in volumes
    assert predecessor["previous_release"] == traffic["release"]
    assert predecessor["previous_unit_sha256"] == traffic["verified_live_unit_sha256"]
    previous_build = json.loads((NATIVE / "benchmarks/results/qwen4-f6ff5241-qualification-20261218.json").read_text())
    assert previous_build["previous_release"] == predecessor["release"]
    assert previous_build["previous_unit_sha256"] == predecessor["verified_live_unit_sha256"]
    assert production["previous_release"] == previous_build["release"]
    # This promotion changed only the release paths in the service unit.
    prior = unit.read_text().replace(production["release"], previous_build["release"])
    assert hashlib.sha256(prior.encode()).hexdigest() == previous_build["verified_live_unit_sha256"]
    assert hashlib.sha256(installed(prior).encode()).hexdigest() == production["previous_unit_sha256"]
    assert production["fingerprint"] == previous_build["fingerprint"]
    assert production["fingerprint"] == predecessor["fingerprint"]
    assert production["fingerprint"] != traffic["fingerprint"]
    assert production["build"]["source_revision"] == "fb0b4a3cfdf4f810592f1bdb3d02dd1f10fa8949"
    series = unit.parent / "upstream-2.10.1"
    for patch, expected in production["build"]["patches"].items():
        source = series / patch
        if not source.is_file():
            source = series / "backports" / patch
        assert hashlib.sha256(source.read_bytes()).hexdigest() == expected
    storage = json.loads((MANAGER / "benchmarks/results/radiance-model-storage-20261214.json").read_text())
    mixed = json.loads((NATIVE / "benchmarks/results/qwen4-mixed-prefill-production-20261213.json").read_text())
    assert storage["previous_unit_sha256"] == mixed["verified_live_unit_sha256"]
    previous = json.loads((MANAGER / "benchmarks/results/radiance-storage-layout-20261214.json").read_text())
    assert previous["previous_unit_sha256"] == storage["verified_live_unit_sha256"]
    assert layout["previous_unit_sha256"] == previous["verified_live_unit_sha256"]
    assert services["previous_unit_sha256"] == layout["verified_live_unit_sha256"]
    previews = json.loads((NATIVE / "benchmarks/results/qwen4-structured-previews-production-20261215.json").read_text())
    assert previews["previous_unit_sha256"] == services["verified_live_unit_sha256"]
    snapshots = json.loads((NATIVE / "benchmarks/results/qwen4-chat-snapshots-production-20261217.json").read_text())
    assert snapshots["previous_unit_sha256"] == previews["verified_live_unit_sha256"]
    uncapped = json.loads((NATIVE / "benchmarks/results/qwen4-uncapped-chat-store-20261217.json").read_text())
    assert uncapped["previous_unit_sha256"] == snapshots["verified_live_unit_sha256"]
    assert traffic["previous_unit_sha256"] == uncapped["verified_live_unit_sha256"]
    assert traffic["previous_release"] == uncapped["release"]
    assert traffic["tier_path"] == uncapped["tier_path"]
    assert traffic["fingerprint"] == uncapped["fingerprint"]
    assert traffic["tier_path"] == snapshots["tier_path"]
    assert traffic["fingerprint"] == snapshots["fingerprint"]
    assert hashlib.sha256(rendered.encode()).hexdigest() == production["verified_live_unit_sha256"]
    deployed = []
    for line in (unit.parent / "native.sha256").read_text().splitlines():
        digest, filename = line.split()
        directory = service if filename == "radiance.yaml" else release
        deployed.append(f"{digest}  {(Path(directory) / filename).resolve()}\n")
    assert hashlib.sha256("".join(deployed).encode()).hexdigest() == production["qwen4_deployed_manifest_sha256"]
    model_root = installed(layout["model_root"])
    model = deployment["weights"]
    assert f"{model_root}/{model}:/models:ro" in volumes
    assert f"ExecStartPre=/usr/bin/test -s {model_root}/{model}/{deployment['files'][0]}" in lines


def test_qwen38_pinned_launcher_and_relocated_chat_paths():
    launcher = ROOT / RUNTIME / "qwen3.8/launch_public_clean_snapshot_server.sh"
    digest = hashlib.sha256(launcher.read_bytes()).hexdigest()
    layout = json.loads((MANAGER / "benchmarks/results/radiance-llm-layout-20261214.json").read_text())
    services = json.loads((LEGACY / "benchmarks/results/qwen38-snapshot-storage-20261217.json").read_text())
    assert digest == services["qwen38_launcher_sha256"]
    assert f"readonly snapshots={layout['qwen38_snapshot_root']}" in launcher.read_text()
    assert '-v "$snapshots":/cache/snapshots' in launcher.read_text()
    assert f"readonly release_root={services['qwen38_runtime']}" in launcher.read_text()
    assert f"readonly cache_root={services['qwen38_cache']}" in launcher.read_text()
    assert f"readonly state_root={services['qwen38_state']}" in launcher.read_text()
    assert '-v "$cache_root/runtime":/cache/runtime' in launcher.read_text()
    assert '-v "$release_root/payload":/cache/payload:ro' in launcher.read_text()
    assert f"readonly launcher_root={services['qwen38_service']}" in launcher.read_text()
    assert "/home/lewis/" not in launcher.read_text()
    helper = (ROOT / "scripts/pi-radiance-launch-helper").read_text()
    release = Path(services["qwen38_service"]).name
    assert f"readonly REMOTE_ROOT=/mnt/ai-nvme/chat/deployments/qwen3.8-27b-uncensored/services/releases/{release}" in helper.splitlines()
    assert "readonly REMOTE_CACHE=/mnt/ai-nvme/chat/deployments/qwen3.8-27b-uncensored/state" in helper.splitlines()
    assert '/mnt/ai-nvme/chat/deployments/qwen3.8-27b-uncensored/snapshots/$SNAPSHOT_ABI/abi.json' in helper
    assert f"readonly REMOTE_LAUNCHER_SHA256={digest}" in helper.splitlines()
    model_root = layout["model_root"]
    assert f"-v {model_root}:/models:ro" in launcher.read_text()
    assert f"draft_model={model_root}/Qwen3.8-27B-DFlash2-FP8" in launcher.read_text()


def test_qwen4_release_manifest_pins_the_qualified_artifacts_and_profile():
    native = ROOT / RUNTIME / "qwen4"
    receipt = native / "qualification.json"
    expected = json.loads(receipt.read_text())["hashes"]
    assert expected["radiance.yaml"] == hashlib.sha256((native / "radiance.yaml").read_bytes()).hexdigest()
    assert sorted((native / "native.sha256").read_text().splitlines()) == sorted(
        f"{digest}  {name}" for name, digest in expected.items()
    )


@pytest.mark.parametrize(
    ("backend", "unit_name"),
    [
        (name, row["unit"])
        for name, row in json.loads((ROOT / PI / "backend-lifecycle.json").read_text())[
            "backends"
        ].items()
        if row["adapter"] == "systemd-fleet"
    ],
)
def test_each_managed_unit_checks_its_mounted_config_before_starting(
    backend, unit_name
):
    native = ROOT / RUNTIME / backend
    lines = (native / unit_name).read_text().replace("\\\n", " ").splitlines()
    (guard,) = [
        shlex.split(line.removeprefix("ExecStartPre="))
        for line in lines
        if line.startswith("ExecStartPre=") and "check_pi_fleet_config.py" in line
    ]
    assert not guard[0].startswith("-"), "systemd must propagate preflight failure"
    checker, policy, checked_file = guard[-3:]
    assert Path(guard[0]).name.startswith("python") or guard[0] == checker
    assert Path(checker).name == "check_pi_fleet_config.py"
    assert Path(policy).name == "pi-fleet-policy.json"
    (start,) = [
        shlex.split(line.removeprefix("ExecStart="))
        for line in lines
        if line.startswith("ExecStart=")
    ]
    (served_file,) = flag_values(start, {"--config"})
    mounts = []
    for volume in flag_values(start, {"-v", "--volume"}):
        parts = volume.split(":")
        if len(parts) >= 2:
            mounts.append((parts[0], parts[1]))
    for mount in flag_values(start, {"--mount"}):
        fields = dict(piece.split("=", 1) for piece in mount.split(",") if "=" in piece)
        if fields.get("type") == "bind":
            mounts.append(
                (
                    fields.get("source") or fields["src"],
                    fields.get("destination") or fields.get("target") or fields["dst"],
                )
            )
    assert (checked_file, served_file) in mounts


def test_standalone_service_preflight_refuses_model_ttl(tmp_path):
    native = ROOT / RUNTIME / "qwen4"
    guard = tmp_path / "check_pi_fleet_config.py"
    policy = tmp_path / "pi-fleet-policy.json"
    config = tmp_path / "radiance.yaml"
    shutil.copy(ROOT / "tools" / guard.name, guard)
    shutil.copy(ROOT / fleet.POLICY, policy)
    shutil.copy(native / config.name, config)
    command = [sys.executable, "-I", str(guard), str(policy), str(config)]
    subprocess.run(command, cwd=tmp_path, check=True, timeout=10)

    changed = yaml.safe_load(config.read_text())
    next(iter(changed["models"].values()))["ttl"] = "5m"
    config.write_text(yaml.safe_dump(changed))
    result = subprocess.run(
        command, cwd=tmp_path, capture_output=True, text=True, check=False, timeout=10
    )
    assert result.returncode != 0
    assert "ttl" in result.stderr


@pytest.mark.parametrize("field,value", [("contextWindow", 4096), ("maxTokens", 1048577)])
def test_pi_model_limits_follow_the_worker(candidate_root, field, value):
    path = candidate_root / PI / "models-candidate.json"
    document = json.loads(path.read_text())
    document["providers"]["candidate-r9700"]["models"][0][field] = value
    path.write_text(json.dumps(document))
    with pytest.raises(ValueError, match=field):
        fleet.render_profile(candidate_root, CANDIDATE)


def test_native_model_file_is_required(candidate_root):
    path = candidate_root / PI / "backend-lifecycle.json"
    manifest = json.loads(path.read_text())
    del manifest["backends"][CANDIDATE]["modelFile"]
    path.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="modelFile"):
        fleet.render_profile(candidate_root, CANDIDATE)
