from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PI_DIR = ROOT / "integrations" / "pi"


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def test_pi_runtime_and_provenance_are_pinned() -> None:
    package = load_json(PI_DIR / "package.json")
    lock = load_json(PI_DIR / "package-lock.json")
    provenance = load_json(PI_DIR / "provenance.json")

    package_name = "@earendil-works/pi-coding-agent"
    version = "0.84.2"
    commit = "914cf1472e715297caa30db4b9535d534a9eb718"
    integrity = (
        "sha512-l4E+B7hgXKWddRo8bC/eSue2aWZjEgJ9xIpf5p0Og+lq8a2TArCwJ0HCoCPCgaBP/"
        "tN4zbYH/wOwvx9pJpeLCA=="
    )

    assert package["dependencies"] == {package_name: version}
    locked = lock["packages"][f"node_modules/{package_name}"]
    assert locked["version"] == version
    assert locked["integrity"] == integrity
    assert provenance["version"] == version
    assert provenance["tag"] == f"v{version}"
    assert provenance["tagCommit"] == commit
    assert provenance["npmGitHead"] == commit
    assert provenance["tarballIntegrity"] == integrity


def test_pi_model_maps_only_supported_thinking_modes() -> None:
    config = load_json(PI_DIR / "models.json")
    provider = config["providers"]["qwen-r9700"]
    model = provider["models"][0]
    compat = provider["compat"]

    assert provider["api"] == "openai-completions"
    assert provider["baseUrl"] == "http://127.0.0.1:8000/v1"
    assert compat["thinkingFormat"] == "chat-template"
    assert compat["chatTemplateKwargs"] == {
        "enable_thinking": {"$var": "thinking.enabled"},
        "preserve_thinking": True,
        "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
    }
    assert compat["supportsThinkingTokenBudget"] is True
    assert compat["requiresReasoningContentOnAssistantMessages"] is False
    assert model["thinkingLevelMap"] == {
        "minimal": None,
        "low": "low",
        "medium": "medium",
        "high": None,
        "xhigh": "xhigh",
        "max": None,
    }
    assert model["contextWindow"] == 253792
    assert model["maxTokens"] == 16384
    assert model["input"] == ["text"]
    assert model["samplingParams"] == {"temperature": 1.0, "top_p": 0.95, "top_k": 20}


def test_agent262_pi_lane_defaults_to_dflash_and_fail_closes_reuse() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "lane=dflash" in launcher
    assert "agent262 Pi lane defaults to DFlash2" in launcher
    assert '"method":"dflash"' in launcher
    assert "not the agent262 DFlash2 backend" in launcher
    assert "QWEN_DFLASH_PREFIX_CACHING=1" in launcher
    assert "--enable-prefix-caching" in launcher
    assert "--mamba-cache-mode align" in launcher
    assert "prefix caching disabled" in launcher
    assert "not using aligned Mamba retention" in launcher


def test_pi_client_stops_when_reused_backend_dies() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "watch_backend()" in launcher
    assert '"http://127.0.0.1:$local_port/health"' in launcher
    assert "backend health lost; stopping Pi" in launcher
    assert "backend_watch_pid" in launcher
    assert 'wait "$pi_pid"' in launcher
    assert "pi-remote-startup-warmup" in launcher
    assert '"max_tokens":9' in launcher
    assert "backend warmup complete; launching Pi" in launcher


def test_remote_backend_cleanup_terminates_engine_children() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "kill_tree()" in launcher
    assert "pgrep -P \"$root\"" in launcher
    assert "trap cleanup_backend EXIT INT TERM" in launcher
    assert '"${args[@]}" &' in launcher
    assert 'wait "$server_pid"' in launcher


def test_generated_profile_config_refresh_is_atomic_and_scoped() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "generated_config=1" in launcher
    assert '[[ -f $config_destination && ! -L $config_destination ]]' in launcher
    assert "generated Pi configuration has the wrong owner" in launcher
    assert 'mktemp "$pi_agent_dir/models.json.next.XXXXXX"' in launcher
    assert 'mv -fT -- "$config_publish" "$config_destination"' in launcher


def run_deployer(
    home: Path, source: Path = PI_DIR / "models.json"
) -> subprocess.CompletedProcess[str]:
    environment = os.environ.copy()
    environment["HOME"] = str(home)
    return subprocess.run(
        [str(ROOT / "scripts" / "deploy-pi-models-config"), "--source", str(source)],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )


def test_pi_config_deployment_creates_then_is_idempotent(tmp_path: Path) -> None:
    first = run_deployer(tmp_path)
    assert first.returncode == 0, first.stderr
    destination = tmp_path / ".pi" / "agent" / "models.json"
    assert load_json(destination) == load_json(PI_DIR / "models.json")
    assert destination.stat().st_mode & 0o777 == 0o600

    second = run_deployer(tmp_path)
    assert second.returncode == 0, second.stderr
    assert "already contains the exact provider" in second.stdout


def test_pi_config_deployment_merges_without_clobbering(tmp_path: Path) -> None:
    destination = tmp_path / ".pi" / "agent" / "models.json"
    destination.parent.mkdir(parents=True)
    destination.write_text(
        json.dumps({"providers": {"existing": {"name": "keep-me", "models": []}}}),
        encoding="utf-8",
    )

    result = run_deployer(tmp_path)
    assert result.returncode == 0, result.stderr
    deployed = load_json(destination)
    assert deployed["providers"]["existing"] == {"name": "keep-me", "models": []}
    assert (
        deployed["providers"]["qwen-r9700"]
        == load_json(PI_DIR / "models.json")["providers"]["qwen-r9700"]
    )


def test_pi_config_deployment_refuses_provider_conflict(tmp_path: Path) -> None:
    destination = tmp_path / ".pi" / "agent" / "models.json"
    destination.parent.mkdir(parents=True)
    original = {"providers": {"qwen-r9700": {"name": "user-owned"}}}
    destination.write_text(json.dumps(original), encoding="utf-8")

    result = run_deployer(tmp_path)
    assert result.returncode == 3
    assert "conflict" in result.stderr
    assert load_json(destination) == original
