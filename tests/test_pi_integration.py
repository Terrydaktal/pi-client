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


def test_radiance_dry_run_enables_announcement_recovery_in_every_project(tmp_path: Path) -> None:
    launcher = ROOT / "scripts" / "pi-remote-qwen-radiance"
    result = subprocess.run(
        [str(launcher), "--dry-run", "--no-install"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "all Radiance chats; hidden continuation after omitted tool announcements; max 2 per user message" in result.stdout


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


def test_coding_turbo_quest96_is_named_sampled_and_provisional() -> None:
    launcher_path = ROOT / "scripts" / "pi-remote-qwen"
    result = subprocess.run(
        [
            str(launcher_path),
            "--dry-run",
            "--no-install",
            "--profile",
            "coding-turbo-quest96",
            "--thinking",
            "xhigh",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert "profile/lane: coding-turbo-quest96 / dflash" in result.stdout
    assert "coding-turbo-quest96 stock sampled (1.0/0.95/20)" in result.stdout
    assert "turbo holdback: 64 tokens (unpromoted)" in result.stdout

    source = launcher_path.read_text(encoding="utf-8")
    for required in (
        "QWEN_CODING_TURBO_QUEST96=1",
        "QWEN_QUEST_PAGE_BUDGET=96",
        "QWEN_QUEST_M8_DUALPHASE=1",
        "QWEN_QUEST_M8_ROW_LOCAL=1",
        "QWEN_RDNA_ENABLE_EXPERIMENTAL_SPLIT_K=1",
        "QWEN_RDNA_W4A16_COMMON_SPLIT_K=1",
        "QWEN_RDNA_W4A16_ACTIVATION_PRECAST=1",
        "QWEN_DFLASH_RAW_FILL_MODE_NONE=1",
        "QWEN_DFLASH_ROCM_OFFLOADING_CONNECTOR=1",
        "QWEN_DFLASH_PERSISTENT_KV=1",
        "QWEN_DFLASH_PERSISTENT_EAGLE_TAIL=1",
        "QWEN_FIXED_SLOT_SNAPSHOT_EXPORT=1",
        "QWEN_FIXED_SLOT_CORRECTED_GENERATION=1",
        "QWEN_DFLASH_FIXED_SLOT_TRUSTED_REPLAY=1",
        "QWEN_DFLASH_ENFORCE_EAGER=1",
        "QWEN_DFLASH_WHOLE_MODEL_ACCEPTED_REPLAY=1",
        "QWEN_GDN_FIXED_SLOT_CACHED_ACCEPTED_COMMIT=1",
        "QWEN_GDN_BA_SERIAL_ROW_EXACT=1",
        "QWEN_LM_HEAD_SERIAL_M8=1",
        "QWEN_CODING_TURBO_HOLDBACK_TOKENS=64",
        "QWEN_GDN_RECOVERSSM_TRUSTED_REPLAY=1",
    ):
        assert required in source


def test_coding_turbo_quest96_refuses_normal_launch_without_promotion() -> None:
    launcher_path = ROOT / "scripts" / "pi-remote-qwen"
    result = subprocess.run(
        [
            str(launcher_path),
            "--no-install",
            "--profile",
            "coding-turbo-quest96",
            "--thinking",
            "xhigh",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 2
    assert "coding-turbo-quest96 is unpromoted" in result.stderr


def test_agent262_greedy_sampling_is_defaulted_and_scoped() -> None:
    launcher_path = ROOT / "scripts" / "pi-remote-qwen"
    launcher = launcher_path.read_text(encoding="utf-8")

    assert "--qualification-greedy-sampling" in launcher
    assert "QWEN_PI_QUALIFICATION_GREEDY" in launcher
    assert "agent262 default greedy (0/1/1)" in launcher
    assert "$public_profile default greedy (0/1/1)" in launcher
    assert "QWEN_LIVE47_GREEDY_STREAM=1" in launcher
    assert "QWEN_CODING_TURBO_HOLDBACK_TOKENS=0" in launcher
    assert "live47-quest96-d7-frozenlock" in launcher
    assert "tracked stochastic (1.0/0.95/20)" in launcher
    assert "requires the experimental agent262/live47/live47-dense DFlash lane" in launcher
    assert 'expected_sampling=\'{"temperature":0,"top_p":1,"top_k":1}\'' in launcher
    assert '"${sampling_deploy_args[@]}"' in launcher

    environment = os.environ.copy()
    environment.pop("QWEN_PI_QUALIFICATION_GREEDY", None)
    result = subprocess.run(
        [
            str(launcher_path),
            "--dry-run",
            "--no-install",
            "--profile",
            "agent262",
            "--experimental-262k",
            "--reuse-existing",
            "--thinking",
            "xhigh",
            "--local-port",
            "8001",
            "--no-install",
            "--session",
            "01940001-0000-7000-8000-000000000001",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr
    assert "sampling:     agent262 default greedy (0/1/1)" in result.stdout
    assert "thinking:     xhigh" in result.stdout
    assert "reuse existing: 1" in result.stdout

    live47 = subprocess.run(
        [
            str(launcher_path),
            "--dry-run",
            "--profile",
            "live47",
            "--reuse-existing",
            "--local-port",
            "8001",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert live47.returncode == 0, live47.stderr
    assert "sampling:     live47 default greedy (0/1/1)" in live47.stdout
    assert "turbo holdback: disabled" in live47.stdout

    live47_greedy = subprocess.run(
        [
            str(launcher_path),
            "--dry-run",
            "--profile",
            "live47",
            "--reuse-existing",
            "--qualification-greedy-sampling",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert live47_greedy.returncode == 0, live47_greedy.stderr
    assert "sampling:     explicit greedy (0/1/1)" in live47_greedy.stdout

    environment["QWEN_PI_QUALIFICATION_GREEDY"] = "0"
    stochastic_control = subprocess.run(
        [
            str(launcher_path),
            "--dry-run",
            "--profile",
            "agent262",
            "--experimental-262k",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert stochastic_control.returncode == 0, stochastic_control.stderr
    assert "sampling:     tracked stochastic (1.0/0.95/20)" in stochastic_control.stdout

    environment.pop("QWEN_PI_QUALIFICATION_GREEDY")
    flag_result = subprocess.run(
        [
            str(launcher_path),
            "--dry-run",
            "--profile",
            "agent262",
            "--experimental-262k",
            "--qualification-greedy-sampling",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert flag_result.returncode == 0, flag_result.stderr
    assert "sampling:     explicit greedy (0/1/1)" in flag_result.stdout

    other_profile = subprocess.run(
        [
            str(launcher_path),
            "--dry-run",
            "--profile",
            "fast64",
            "--lane",
            "tree",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert other_profile.returncode == 0, other_profile.stderr
    assert "sampling:     tracked stochastic (1.0/0.95/20)" in other_profile.stdout


def test_qualification_greedy_sampling_environment_is_fail_closed() -> None:
    launcher_path = ROOT / "scripts" / "pi-remote-qwen"
    environment = os.environ.copy()
    environment["QWEN_PI_QUALIFICATION_GREEDY"] = "true"
    invalid_environment = subprocess.run(
        [str(launcher_path), "--dry-run"],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert invalid_environment.returncode == 2
    assert "must be exactly 0 or 1" in invalid_environment.stderr

    wrong_lane = subprocess.run(
        [
            str(launcher_path),
            "--dry-run",
            "--qualification-greedy-sampling",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert wrong_lane.returncode == 2
    assert "requires the experimental agent262/live47/live47-dense DFlash lane" in wrong_lane.stderr


def test_pi_client_stops_when_reused_backend_dies() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "watch_backend()" in launcher
    assert '"http://127.0.0.1:$local_port/health"' in launcher
    assert "backend health lost; stopping Pi" in launcher
    assert "remote backend stderr tail follows" in launcher
    assert 'tail -n 160 -- "$backend_log"' in launcher
    assert 'tail -n 160 -- "$remote_backend_log"' in launcher
    assert 'target=$(readlink -e -- "/proc/$api_pid/fd/2"' in launcher
    assert "no owned backend stderr was captured by this attachment" in launcher
    assert "backend_watch_pid" in launcher
    assert 'set +e\nwait "$pi_pid"\npi_status=$?' in launcher
    assert "pi_status=$shutdown_signal_status\nfi\nset -e" in launcher
    assert 'wait "$pi_pid"' in launcher
    assert "trap cleanup EXIT\ntrap 'request_shutdown INT' INT" in launcher
    assert "trap 'request_shutdown TERM' TERM" in launcher
    assert 'kill -TERM "$pi_pid"' in launcher
    assert (
        "if ((shutdown_signal_status != 0)); then\n\tpi_status=$shutdown_signal_status"
        not in launcher
    )
    assert 'while owned_pi_process; do\n\t\twait "$pi_pid"' in launcher
    assert "pi_start=$(awk '{print $22}' \"/proc/$pi_pid/stat\"" in launcher
    assert 'mkdir -m 0700 -- "$backend_health_lost_marker"' in launcher
    assert "backend_watch_status != 0 && backend_watch_status != 143" in launcher
    assert "backend health is lost; latest prompt remains in the transcript" in launcher
    assert launcher.index("while owned_pi_process") < launcher.index(
        "flush_latest_snapshot_head\nelif"
    )
    assert launcher.index("flush_latest_snapshot_head\nelif") > launcher.index('wait "$pi_pid"')
    assert "pi-remote-startup-warmup" in launcher
    assert '"max_tokens":9' in launcher
    assert "backend warmup complete; launching Pi" in launcher


def test_reuse_existing_never_submits_the_startup_warmup() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "$reuse_existing == 0" in launcher
    assert "reused backend validated; skipping mutating startup warmup" in launcher
    assert "do not submit a speculative request" in launcher
    assert "attaching to existing %s/%s" in launcher
    assert "existing backend ready; launching Pi" in launcher


def test_pi_starts_offline_and_tunnel_wait_has_no_fixed_one_second_delay() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert '"PI_CODING_AGENT_DIR=$pi_agent_dir"' in launcher
    assert "'PI_OFFLINE=1'" in launcher
    assert "[[ -t 0 && -t 1 ]]" in launcher
    assert '"${pi_extra_args[@]}" </dev/tty &' in launcher
    assert "made Pi see stdinIsTTY=false" in launcher
    assert "sleep 0.05" in launcher
    assert "tunnel_ready=1" in launcher
    assert "tunnel_pid=$!\n\tsleep 1\n" not in launcher


def test_pi_progress_extension_reports_prefill_and_hidden_reasoning() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")
    radiance_launcher = (ROOT / "scripts" / "pi-remote-qwen-radiance").read_text(
        encoding="utf-8"
    )
    extension = PI_DIR / "qwen-progress.mjs"
    source = extension.read_text(encoding="utf-8")
    scheduler_module = PI_DIR / "qwen-radiance-scheduler-telemetry.mjs"
    scheduler_source = scheduler_module.read_text(encoding="utf-8")
    scheduler_helper = ROOT / "scripts" / "qwen-radiance-scheduler-status"

    assert 'progress_extension="$project_root/integrations/pi/qwen-progress.mjs"' in launcher
    assert '--extension "$progress_extension"' in launcher
    assert "ctx.getContextUsage()?.tokens" in source
    assert 'phase = "KV lookup/prefill"' in source
    assert 'update.type === "thinking_delta"' in source
    assert "continuous_usage_stats" in source
    assert 'update.type === "usage_update"' in source
    assert "exactOutputTokens" in source
    assert "t/s avg" in source
    assert "setWorkingMessage" in source
    assert "setStatus" in source
    assert "setInterval" in source
    assert "clearInterval" in source
    assert 'pi.on("message_end"' in source
    assert 'pi.on("session_shutdown"' in source
    assert "event?.payload" in source
    assert "createSchedulerTelemetry" in source
    assert 'request?.state === "paused"' in source
    assert "another chat" in source
    assert "backend token count observed unchanged" in source
    assert scheduler_helper.stat().st_mode & 0o111
    assert (
        'scheduler_telemetry_module="$project_root/integrations/pi/'
        'qwen-radiance-scheduler-telemetry.mjs"' in radiance_launcher
    )
    assert (
        'scheduler_status_helper="$project_root/scripts/'
        'qwen-radiance-scheduler-status"' in radiance_launcher
    )
    assert (
        'QWEN_RADIANCE_SCHEDULER_HELPER="$scheduler_status_helper"'
        in radiance_launcher
    )
    assert "radianceChatIdentity" in scheduler_source
    assert "scheduler.json" in scheduler_source


def test_pi_progress_extension_advances_on_usage_only_updates() -> None:
    extension_url = (PI_DIR / "qwen-progress.mjs").as_uri()
    harness = f"""
import progress from {json.dumps(extension_url)};

const handlers = new Map();
progress({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const working = [];
const ctx = {{
  mode: "tui",
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  getContextUsage() {{ return {{ tokens: 100_000 }}; }},
  ui: {{
    setStatus() {{}},
    setWorkingMessage(value) {{ if (value !== undefined) working.push(value); }},
  }},
}};
const payload = {{ stream: true }};
await handlers.get("before_provider_request")({{ payload }}, ctx);
const partial = {{ usage: {{ output: 898, reasoning: 898 }} }};
await handlers.get("message_update")({{
  assistantMessageEvent: {{ type: "thinking_delta", delta: "x", partial }},
}}, ctx);
partial.usage.output = 4_000;
await handlers.get("message_update")({{
  assistantMessageEvent: {{ type: "usage_update", partial }},
}}, ctx);
if (!working.at(-1).includes("Qwen reasoning: 4,000 tok (898 reasoning)")) process.exit(10);
await handlers.get("session_shutdown")({{}}, ctx);
"""
    subprocess.run(["node", "--input-type=module", "-e", harness], check=True)


def test_pi_progress_extension_never_reuses_a_stale_event_context() -> None:
    extension_url = (PI_DIR / "qwen-progress.mjs").as_uri()
    harness = f"""
import progress from {json.dumps(extension_url)};

const handlers = new Map();
progress({{ on(name, handler) {{ handlers.set(name, handler); }} }});
let stale = false;
const ui = {{ setStatus() {{}}, setWorkingMessage() {{}} }};
const ctx = {{
  get mode() {{ if (stale) throw new Error("stale mode"); return "tui"; }},
  get model() {{
    if (stale) throw new Error("stale model");
    return {{ provider: "qwen-r9700", api: "openai-completions" }};
  }},
  get ui() {{ if (stale) throw new Error("stale ui"); return ui; }},
  getContextUsage() {{ if (stale) throw new Error("stale usage"); return {{ tokens: 40_000 }}; }},
}};
await handlers.get("before_provider_request")({{ payload: {{ stream: true }} }}, ctx);
stale = true;
await handlers.get("after_provider_response")({{}}, ctx);
await handlers.get("message_update")({{
  assistantMessageEvent: {{ type: "usage_update", partial: {{ usage: {{ output: 1 }} }} }},
}}, ctx);
await handlers.get("session_shutdown")({{}}, ctx);
"""
    subprocess.run(["node", "--input-type=module", "-e", harness], check=True)


def test_pinned_pi_runtime_forwards_usage_only_stream_updates() -> None:
    installer = (ROOT / "scripts" / "install-pi-coding-agent").read_text(encoding="utf-8")
    patcher = ROOT / "scripts" / "patch-pi-streaming-usage"
    source = patcher.read_text(encoding="utf-8")

    assert patcher.stat().st_mode & 0o111
    assert 'usage_patch_script="$project_root/scripts/patch-pi-streaming-usage"' in installer
    assert '"$usage_patch_script" --apply "$runtime"' in installer
    assert '"$usage_patch_script" --check "$runtime"' in installer
    assert 'stream.push({ type: "usage_update", partial: output });' in source
    assert 'case "usage_update":' in source


def test_pinned_pi_runtime_wraps_the_footer_and_inlines_shared_gpu_temperatures() -> None:
    installer = (ROOT / "scripts" / "install-pi-coding-agent").read_text(encoding="utf-8")
    launcher = (ROOT / "scripts" / "pi-remote-qwen-radiance").read_text(encoding="utf-8")
    patcher = ROOT / "scripts" / "patch-pi-footer"
    helper = ROOT / "scripts" / "qwen-radiance-gpu-temperature"
    extension = PI_DIR / "qwen-gpu-temperature.mjs"
    patch_source = patcher.read_text(encoding="utf-8")
    extension_source = extension.read_text(encoding="utf-8")

    assert patcher.stat().st_mode & 0o111
    assert helper.stat().st_mode & 0o111
    assert 'footer_patch_script="$project_root/scripts/patch-pi-footer"' in installer
    assert '"$footer_patch_script" --apply "$runtime"' in installer
    assert '"$footer_patch_script" --check "$runtime"' in installer
    assert "wrapTextWithAnsi" in patch_source
    assert "wrappedRight" in patch_source
    assert 'qwen-gpu-temperature' in patch_source
    assert 'gpu_temperature_extension="$project_root/integrations/pi/qwen-gpu-temperature.mjs"' in launcher
    assert '--extension "$gpu_temperature_extension"' in launcher
    assert 'QWEN_RADIANCE_GPU_TEMPERATURE_STATE="$gpu_temperature_state"' in launcher
    assert 'QWEN_RADIANCE_GPU_TEMPERATURE_HELPER="$gpu_temperature_helper"' in launcher
    assert "junction_millicelsius" in extension_source
    assert "edge_millicelsius" in extension_source
    assert "fan_percent" in extension_source


def test_pinned_pi_runtime_requires_complete_final_tool_json() -> None:
    installer = (ROOT / "scripts" / "install-pi-coding-agent").read_text(encoding="utf-8")
    patcher = ROOT / "scripts" / "patch-pi-tool-call-integrity"
    source = patcher.read_text(encoding="utf-8")

    assert patcher.stat().st_mode & 0o111
    assert (
        'tool_integrity_patch_script="$project_root/scripts/patch-pi-tool-call-integrity"'
        in installer
    )
    assert '"$tool_integrity_patch_script" --apply "$runtime"' in installer
    assert '"$tool_integrity_patch_script" --check "$runtime"' in installer
    assert "completeArguments = JSON.parse(block.partialArgs);" in source
    assert "parseStreamingJson(block.partialArgs)" in source
    assert "Provider tool-call integrity server error" in source
    assert "chunk.error !== undefined" in source
    assert "Provider streaming error" in source
    assert "slice(0, 1024)" in source


def test_pinned_pi_runtime_hides_only_authenticated_internal_guard_retries() -> None:
    installer = (ROOT / "scripts" / "install-pi-coding-agent").read_text(encoding="utf-8")
    patcher = ROOT / "scripts" / "patch-pi-internal-guard-retry"
    source = patcher.read_text(encoding="utf-8")

    assert patcher.stat().st_mode & 0o111
    assert (
        'internal_guard_retry_patch_script="$project_root/scripts/patch-pi-internal-guard-retry"'
        in installer
    )
    assert '"$internal_guard_retry_patch_script" --apply "$runtime"' in installer
    assert '"$internal_guard_retry_patch_script" --check "$runtime"' in installer
    assert 'Symbol.for("qwen-r9700:internal-guard-retry:v1")' in source
    assert "retrySettings.enabled" in source
    assert "this._retryAttempt < retrySettings.maxRetries" in source
    assert "this._isRetryableError(event.message)" in source


def test_pinned_pi_runtime_compacts_before_tool_loop_continuations() -> None:
    installer = (ROOT / "scripts" / "install-pi-coding-agent").read_text(encoding="utf-8")
    patcher = ROOT / "scripts" / "patch-pi-precontinuation-compaction"
    source = patcher.read_text(encoding="utf-8")

    assert patcher.stat().st_mode & 0o111
    assert (
        'precontinuation_compaction_patch_script="$project_root/scripts/'
        'patch-pi-precontinuation-compaction"'
        in installer
    )
    assert '"$precontinuation_compaction_patch_script" --apply "$runtime"' in installer
    assert '"$precontinuation_compaction_patch_script" --check "$runtime"' in installer
    assert 'turn.message.stopReason === "toolUse"' in source
    assert "estimateMessagesTokens(turn.toolResults)" in source
    assert 'this._runAutoCompaction("threshold", false)' in source
    assert "did not commit" in source


def test_pi_repetition_guard_is_loaded_after_progress() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")
    progress = '--extension "$progress_extension"'
    guard = '--extension "$repetition_guard_extension"'

    guard_definition = (
        'repetition_guard_extension="$project_root/integrations/pi/qwen-repetition-guard.mjs"'
    )
    assert guard_definition in launcher
    assert launcher.count(guard) == 1
    assert launcher.index(progress) < launcher.index(guard)
    assert '"${pi_extensions[@]}"' in launcher
    assert (
        "Server repetition detection and one bounded corrective stochastic recovery attempt"
        in launcher
    )


def test_pi_repetition_guard_lifecycle() -> None:
    extension_url = (PI_DIR / "qwen-repetition-guard.mjs").as_uri()
    harness = f"""
import guard, {{ REPETITION_DETECTION }} from {json.dumps(extension_url)};

const handlers = new Map();
guard({{ on(name, handler) {{ handlers.set(name, handler); }} }});

const statuses = [];
const ctx = {{
  mode: "tui",
  model: {{
    provider: "qwen-r9700",
    api: "openai-completions",
  }},
  ui: {{ setStatus(key, message) {{ statuses.push([key, message]); }} }},
}};

const greedyPayload = {{
  model: "qwen3.8-27b-frozenlock",
  stream: true,
  temperature: 0,
  top_p: 1,
  top_k: 1,
  messages: [{{ role: "user", content: "private payload is not inspected" }}],
}};
const initial = await handlers.get("before_provider_request")({{ payload: greedyPayload }}, ctx);
if (initial.temperature !== 0 || initial.top_p !== 1 || initial.top_k !== 1) process.exit(9);
if (
  JSON.stringify(initial.repetition_detection) !== JSON.stringify(REPETITION_DETECTION)
) process.exit(10);
if (initial.messages !== greedyPayload.messages) process.exit(11);

const repeated = {{
  role: "assistant",
  provider: "qwen-r9700",
  api: "openai-completions",
  model: "qwen3.8-27b-frozenlock",
  stopReason: "error",
  rawStopReason: "repetition",
  errorMessage: "Provider finish_reason: repetition",
  content: [
    {{ type: "thinking", thinking: "discard me" }},
    {{ type: "toolCall", id: "unsafe", name: "bash", arguments: {{ command: "false" }} }},
  ],
  usage: {{ input: 1, output: 8 }},
}};
	const firstFailure = await handlers.get("message_end")({{ message: repeated }}, ctx);
	if (firstFailure.message.content.length !== 0) process.exit(12);
	if (firstFailure.message.stopReason !== "error") process.exit(13);
	if (!firstFailure.message.errorMessage.includes("server error")) process.exit(14);
	const internalRetry = Symbol.for("qwen-r9700:internal-guard-retry:v1");
	if (firstFailure.message[internalRetry] !== true) process.exit(34);
	if (!statuses.at(-1)[1].includes("retrying once")) process.exit(15);

const fallback = await handlers.get("before_provider_request")({{ payload: greedyPayload }}, ctx);
if (
  fallback.temperature !== 1 || fallback.top_p !== 0.95 || fallback.top_k !== 20
) process.exit(16);
if (
  JSON.stringify(fallback.repetition_detection) !== JSON.stringify(REPETITION_DETECTION)
) process.exit(17);
if (fallback.messages !== greedyPayload.messages) process.exit(29);

const recovered = {{
  ...repeated,
  stopReason: "stop",
  rawStopReason: "stop",
  errorMessage: undefined,
  content: [{{ type: "text", text: "valid recovery" }}],
}};
const success = await handlers.get("message_end")({{ message: recovered }}, ctx);
if (success !== undefined) process.exit(18);
if (!statuses.at(-1)[1].includes("recovery succeeded")) process.exit(19);

await handlers.get("before_provider_request")({{ payload: greedyPayload }}, ctx);
await handlers.get("message_end")({{ message: repeated }}, ctx);
const secondFallback = await handlers.get("before_provider_request")(
  {{ payload: greedyPayload }}, ctx
);
if (secondFallback.temperature !== 1) process.exit(20);
const secondFailure = await handlers.get("message_end")({{ message: repeated }}, ctx);
	if (secondFailure.message.content.length !== 0) process.exit(21);
	if (secondFailure.message.errorMessage.includes("server error")) process.exit(22);
	if (secondFailure.message[internalRetry] !== undefined) process.exit(35);
if (!statuses.at(-1)[1].includes("stopped safely")) process.exit(23);

await handlers.get("agent_settled")({{}}, ctx);
const nextTurn = await handlers.get("before_provider_request")({{ payload: greedyPayload }}, ctx);
if (nextTurn.temperature !== 0 || nextTurn.top_p !== 1 || nextTurn.top_k !== 1) process.exit(24);

const stochastic = await handlers.get("before_provider_request")({{
  payload: {{ ...greedyPayload, temperature: 1, top_p: 0.95, top_k: 20 }},
}}, ctx);
if (
  stochastic.temperature !== 1 || stochastic.repetition_detection.min_count !== 7
) process.exit(25);
const stochasticFailure = await handlers.get("message_end")({{ message: repeated }}, ctx);
if (!stochasticFailure.message.errorMessage.includes("server error")) process.exit(26);
const stochasticRetry = await handlers.get("before_provider_request")({{
  payload: {{ ...greedyPayload, temperature: 1, top_p: 0.95, top_k: 20 }},
}}, ctx);
if (
  stochasticRetry.temperature !== 1 || stochasticRetry.top_p !== 0.95 ||
  stochasticRetry.top_k !== 20
) process.exit(28);

const untouched = await handlers.get("before_provider_request")({{
  payload: greedyPayload,
}}, {{ ...ctx, model: {{ provider: "other", api: "openai-completions" }} }});
if (untouched !== undefined) process.exit(27);

for (const model of [
  "qwen3.8-27b-frozenlock",
  "qwen3.8-27b-hauhau-aggressive",
  "qwen3.8-27b-philbert-aggressive",
  "qwen3.8-27b-hauhau-delta-aggressive",
]) {{
  await handlers.get("agent_settled")({{}}, ctx);
  const modelPayload = {{ ...greedyPayload, model }};
  const guarded = await handlers.get("before_provider_request")(
    {{ payload: modelPayload }}, ctx
  );
  if (guarded.temperature !== 0 || guarded.top_p !== 1 || guarded.top_k !== 1) {{
    process.exit(30);
  }}
  const modelFailure = await handlers.get("message_end")({{
    message: {{ ...repeated, model }},
  }}, ctx);
  if (!modelFailure.message.errorMessage.includes("server error")) process.exit(31);
  const modelFallback = await handlers.get("before_provider_request")(
    {{ payload: modelPayload }}, ctx
  );
  if (
    modelFallback.temperature !== 1 || modelFallback.top_p !== 0.95 ||
    modelFallback.top_k !== 20
  ) process.exit(32);
}}

await handlers.get("agent_settled")({{}}, ctx);
const untracked = await handlers.get("message_end")({{
  message: {{
    ...repeated,
    model: "qwen3.8-27b-future-unqualified",
    stopReason: "stop",
    rawStopReason: "stop",
    content: [{{ type: "text", text: "Now I'll run the command:" }}],
  }},
}}, ctx);
if (untracked !== undefined) process.exit(33);
	"""
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr


def test_pi_repetition_guard_recovers_announced_action_without_tool_call() -> None:
    extension_url = (PI_DIR / "qwen-repetition-guard.mjs").as_uri()
    harness = f"""
import guard from {json.dumps(extension_url)};

const handlers = new Map();
guard({{ on(name, handler) {{ handlers.set(name, handler); }} }});
const statuses = [];
const ctx = {{
  mode: "tui",
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  ui: {{ setStatus(key, message) {{ statuses.push([key, message]); }} }},
}};
const payload = {{
  model: "qwen3.8-27b-frozenlock", stream: true,
  temperature: 0, top_p: 1, top_k: 1,
  messages: [{{ role: "user", content: "resume" }}],
}};
const base = {{
  role: "assistant", provider: "qwen-r9700", api: "openai-completions",
  model: "qwen3.8-27b-frozenlock", stopReason: "stop", rawStopReason: "stop",
  usage: {{ input: 200000, output: 156 }},
}};

for (const [index, text] of [
  "Now re-testing the extension load via jiti (as pi does):",
  "Now, let's re-test the extension load using jiti:",
  "Next running the extension smoke test:",
  "I\\u2019ll inspect the emitted module now:",
  "Both endpoints were empty. Let me probe what the service actually exposes:",
  "Resuming. Let me confirm which endpoints exist and pull the DEX data I need:",
].entries()) {{
  await handlers.get("agent_settled")({{}}, ctx);
  await handlers.get("before_provider_request")({{ payload }}, ctx);
  const caught = await handlers.get("message_end")({{
    message: {{ ...base, content: [{{ type: "text", text }}] }},
  }}, ctx);
  if (caught?.message?.rawStopReason !== "premature_action_stop") process.exit(30 + index);
}}

await handlers.get("agent_settled")({{}}, ctx);
await handlers.get("before_provider_request")({{ payload }}, ctx);
const omitted = await handlers.get("message_end")({{
  message: {{ ...base, content: [{{
    type: "text",
    text: "I have the complete implementations. Now I'll vendor them into lib/truncate.ts:",
  }}] }},
}}, ctx);
if (omitted.message.stopReason !== "error") process.exit(9);
if (omitted.message.rawStopReason !== "premature_action_stop") process.exit(10);
if (omitted.message.content.length !== 0) process.exit(11);
if (!omitted.message.errorMessage.includes("server error")) process.exit(12);
if (!statuses.at(-1)[1].includes("retrying once")) process.exit(13);

const retry = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (retry.temperature !== 1 || retry.top_p !== 0.95 || retry.top_k !== 20) process.exit(14);
const recoveryMarker = Symbol.for("qwen-r9700:ephemeral-recovery-request:v1");
if (retry[recoveryMarker] !== true) process.exit(33);
if (JSON.stringify(retry).includes("ephemeral-recovery")) process.exit(34);
if (payload.messages.length !== 1 || retry.messages === payload.messages) process.exit(27);
if (retry.messages.length !== 3) process.exit(28);
if (
  retry.messages[1].role !== "assistant" ||
  !retry.messages[1].content.includes("vendor them into lib/truncate.ts")
) process.exit(29);
if (
  retry.messages[2].role !== "user" ||
  !retry.messages[2].content.includes("emit the actual structured tool call")
) process.exit(30);
const recovered = await handlers.get("message_end")({{
  message: {{
    ...base,
    stopReason: "toolUse",
    rawStopReason: "toolUse",
    content: [
      {{ type: "text", text: "I'll write the file now:" }},
      {{ type: "toolCall", id: "write-1", name: "edit", arguments: {{}} }},
    ],
  }},
}}, ctx);
if (recovered !== undefined) process.exit(15);
if (!statuses.at(-1)[1].includes("recovery succeeded")) process.exit(16);

await handlers.get("before_provider_request")({{ payload }}, ctx);
const ordinary = await handlers.get("message_end")({{
  message: {{ ...base, content: [{{ type: "text", text: "The implementation is complete." }}] }},
}}, ctx);
if (ordinary !== undefined) process.exit(17);

await handlers.get("before_provider_request")({{ payload }}, ctx);
const thinkingOnly = await handlers.get("message_end")({{
  message: {{ ...base, content: [{{
    type: "thinking",
    thinking: "Let's create the lib/truncate.ts file with the vendored implementation.",
  }}] }},
}}, ctx);
if (thinkingOnly.message.rawStopReason !== "premature_action_stop") process.exit(22);
if (!thinkingOnly.message.errorMessage.includes("server error")) process.exit(23);
const thinkingRetry = await handlers.get("before_provider_request")({{ payload }}, ctx);
if (thinkingRetry.temperature !== 1) process.exit(24);
if (
  thinkingRetry.messages.length !== 2 ||
  thinkingRetry.messages[1].role !== "user" ||
  !thinkingRetry.messages[1].content.includes("Do not narrate")
) process.exit(31);
const thinkingRecovered = await handlers.get("message_end")({{
  message: {{
    ...base,
    stopReason: "toolUse",
    rawStopReason: "toolUse",
    content: [{{ type: "toolCall", id: "write-2", name: "edit", arguments: {{}} }}],
  }},
}}, ctx);
if (thinkingRecovered !== undefined) process.exit(25);

await handlers.get("before_provider_request")({{ payload }}, ctx);
const first = await handlers.get("message_end")({{
  message: {{
    ...base,
    content: [{{ type: "text", text: "Let me test this exact implementation:" }}],
  }},
}}, ctx);
if (!first.message.errorMessage.includes("server error")) process.exit(18);
await handlers.get("before_provider_request")({{ payload }}, ctx);
const second = await handlers.get("message_end")({{
  message: {{ ...base, content: [{{ type: "text", text: "Now I'll run the test suite:" }}] }},
}}, ctx);
if (second.message.errorMessage.includes("server error")) process.exit(19);
if (!second.message.errorMessage.includes("omitted again")) process.exit(20);

await handlers.get("agent_settled")({{}}, ctx);
await handlers.get("before_provider_request")({{ payload }}, ctx);
const period = await handlers.get("message_end")({{
  message: {{ ...base, content: [{{ type: "text", text: "Now I'll create the file." }}] }},
}}, ctx);
if (!period.message.errorMessage.includes("server error")) process.exit(26);
"""
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr


def test_pi_progress_extension_lifecycle() -> None:
    extension_url = (PI_DIR / "qwen-progress.mjs").as_uri()
    harness = f"""
import progress from {json.dumps(extension_url)};

let now = 1_000;
Object.defineProperty(globalThis, "performance", {{
  value: {{ now() {{ return now; }} }},
  configurable: true,
}});

const handlers = new Map();
progress({{ on(name, handler) {{ handlers.set(name, handler); }} }});

const messages = [];
const statuses = [];
const ctx = {{
  mode: "tui",
  model: {{ provider: "qwen-r9700", api: "openai-completions" }},
  getContextUsage() {{ return {{ tokens: 59_417 }}; }},
  ui: {{
    setWorkingMessage(message) {{ messages.push(message); }},
    setStatus(key, message) {{ statuses.push([key, message]); }},
  }},
}};

await handlers.get("agent_start")({{}}, ctx);
const replacement = await handlers.get("before_provider_request")({{
  payload: {{
    stream: true,
    stream_options: {{ include_usage: true, retained: "yes" }},
  }},
}}, ctx);
if (replacement.stream_options.include_usage !== true) process.exit(9);
if (replacement.stream_options.continuous_usage_stats !== true) process.exit(10);
if (replacement.stream_options.retained !== "yes") process.exit(11);
if (!messages.at(-1).includes("KV lookup/prefill (~59.4K ctx)")) process.exit(10);
await handlers.get("after_provider_response")({{}}, ctx);
if (
  !messages.at(-1).includes("backend response open · waiting for provider stream")
) process.exit(12);

now = 11_000;
await handlers.get("message_update")({{
  assistantMessageEvent: {{
    type: "thinking_delta",
    delta: "content is not counted",
    partial: {{ usage: {{ output: 8 }} }},
  }},
}}, ctx);
if (!messages.at(-1).includes("Qwen reasoning: 8 tok")) process.exit(13);
if (!messages.at(-1).includes("measuring t/s")) process.exit(14);

now = 12_000;
await handlers.get("message_update")({{
  assistantMessageEvent: {{
    type: "thinking_delta",
    delta: "still not counted",
    partial: {{ usage: {{ output: 79 }} }},
  }},
}}, ctx);
if (!messages.at(-1).includes("71.0 t/s, 71.0 t/s avg")) process.exit(15);
if (!messages.at(-1).includes("first data")) process.exit(16);

now = 13_000;
await handlers.get("message_end")({{
  message: {{ role: "assistant", usage: {{ output: 157 }} }},
}}, ctx);
if (statuses.at(-1)[1] !== undefined) process.exit(17);
if (!messages.at(-1).includes("model response ended")) process.exit(18);
if (messages.at(-1).includes("t/s")) process.exit(25);

// A second provider request in the same tool-using agent turn must have its own
// clock and output-token baseline.  The 20 seconds spent between requests must
// not depress the displayed decode rate.
now = 33_000;
await handlers.get("before_provider_request")({{
  payload: {{ stream: true }},
}}, ctx);
if (!messages.at(-1).includes("KV lookup/prefill (~59.4K ctx)")) process.exit(23);
now = 43_000;
await handlers.get("message_update")({{
  assistantMessageEvent: {{
    type: "thinking_delta",
    delta: "new response",
    partial: {{ usage: {{ output: 10 }} }},
  }},
}}, ctx);
now = 44_000;
await handlers.get("message_update")({{
  assistantMessageEvent: {{
    type: "thinking_delta",
    delta: "new response continues",
    partial: {{ usage: {{ output: 70 }} }},
  }},
}}, ctx);
if (!messages.at(-1).includes("60.0 t/s, 60.0 t/s avg")) process.exit(24);

await handlers.get("agent_settled")({{}}, ctx);
if (messages.at(-1) !== undefined) process.exit(19);

const malformed = await handlers.get("before_provider_request")({{
  payload: {{ stream: true, stream_options: "invalid" }},
}}, ctx);
if (malformed !== undefined) process.exit(20);
await handlers.get("agent_settled")({{}}, ctx);

const otherCtx = {{
  ...ctx,
  model: {{ provider: "other", api: "openai-completions" }},
}};
const untouched = await handlers.get("before_provider_request")({{
  payload: {{ stream: true, stream_options: {{ include_usage: true }} }},
}}, otherCtx);
if (untouched !== undefined) process.exit(21);
await handlers.get("agent_settled")({{}}, otherCtx);

const printMessages = [];
const printCtx = {{
  ...ctx,
  mode: "print",
  ui: {{ setWorkingMessage(message) {{ printMessages.push(message); }} }},
}};
await handlers.get("agent_start")({{}}, printCtx);
await handlers.get("before_provider_request")({{}}, printCtx);
await handlers.get("message_update")({{
  assistantMessageEvent: {{ type: "text_delta", delta: "not rendered" }},
}}, printCtx);
await handlers.get("agent_end")({{}}, printCtx);
if (printMessages.length !== 0) process.exit(22);
"""
    result = subprocess.run(
        ["node", "--input-type=module", "--eval", harness],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr


def test_remote_backend_cleanup_signals_only_authenticated_api_parent() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "kill_tree()" not in launcher
    assert "owned_server_child()" in launcher
    assert "trap cleanup_backend EXIT INT TERM" in launcher
    assert '"${args[@]}" &' in launcher
    assert 'kill -TERM "$server_pid"' in launcher
    assert 'wait "$server_pid"' in launcher
    assert "Signal only the API/launcher parent" in launcher


def test_rolling_snapshot_mode_does_not_pin_the_parent_manifest() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "snapshot_pi_mode=resume_checkpoint" in launcher
    assert "if [[ $snapshot_pi_mode == resume ]]; then" in launcher
    assert '"QWEN_PI_FIXED_SLOT_MANIFEST_SHA256=$snapshot_manifest_sha256"' in launcher


def test_generated_profile_config_refresh_is_atomic_and_scoped() -> None:
    launcher = (ROOT / "scripts" / "pi-remote-qwen").read_text(encoding="utf-8")

    assert "generated_config=1" in launcher
    assert "[[ -f $config_destination && ! -L $config_destination ]]" in launcher
    assert "generated Pi configuration has the wrong owner" in launcher
    assert '"$deploy_script" --replace-provider --source "$config_source"' in launcher
    assert "preserves unrelated Pi providers and top-level state atomically" in launcher


def prepare_fake_pi_launcher(home: Path) -> dict[str, str]:
    fake_bin = home / "fake-bin"
    fake_bin.mkdir(parents=True)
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
    pi_link.parent.mkdir(parents=True)
    pi_link.symlink_to(fake_pi)

    environment = os.environ.copy()
    environment["HOME"] = str(home)
    environment["PATH"] = f"{fake_bin}:{environment['PATH']}"
    environment.pop("QWEN_PI_QUALIFICATION_GREEDY", None)
    return environment


def run_pi_launcher_to_remote_preflight(
    home: Path, *arguments: str
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            str(ROOT / "scripts" / "pi-remote-qwen"),
            "--no-install",
            *arguments,
        ],
        check=False,
        capture_output=True,
        text=True,
        env=prepare_fake_pi_launcher(home),
    )


def test_agent262_generated_settings_disable_idle_timeout_without_clobbering(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"
    settings = home / ".local/state/qwen-r9700/pi-remote/agent-agent262-8001/settings.json"
    settings.parent.mkdir(parents=True)
    original = {
        "theme": "keep-me",
        "retry": {"enabled": False, "maxRetries": 7},
        "httpIdleTimeoutMs": 300_000,
    }
    settings.write_text(json.dumps(original), encoding="utf-8")

    result = run_pi_launcher_to_remote_preflight(
        home,
        "--profile",
        "agent262",
        "--experimental-262k",
        "--reuse-existing",
        "--local-port",
        "8001",
    )

    assert result.returncode == 17, result.stderr
    assert "Pi HTTP idle timeout: disabled for agent262 cold prefill" in result.stderr
    deployed = load_json(settings)
    assert deployed["httpIdleTimeoutMs"] == 0
    assert deployed["theme"] == original["theme"]
    assert deployed["retry"] == original["retry"]
    assert settings.stat().st_mode & 0o777 == 0o600


def test_agent262_generated_settings_fail_closed_on_malformed_json(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"
    settings = home / ".local/state/qwen-r9700/pi-remote/agent-agent262-8001/settings.json"
    settings.parent.mkdir(parents=True)
    original = b'{"theme":"keep",not-json'
    settings.write_bytes(original)

    result = run_pi_launcher_to_remote_preflight(
        home,
        "--profile",
        "agent262",
        "--experimental-262k",
        "--reuse-existing",
        "--local-port",
        "8001",
    )

    assert result.returncode == 2
    assert "generated Pi settings are not a valid JSON object" in result.stderr
    assert settings.read_bytes() == original


def test_agent262_generated_settings_refuse_symlinks(tmp_path: Path) -> None:
    home = tmp_path / "home"
    settings = home / ".local/state/qwen-r9700/pi-remote/agent-agent262-8001/settings.json"
    settings.parent.mkdir(parents=True)
    target = home / "user-settings.json"
    original = b'{"httpIdleTimeoutMs":300000,"theme":"keep"}'
    target.write_bytes(original)
    settings.symlink_to(target)

    result = run_pi_launcher_to_remote_preflight(
        home,
        "--profile",
        "agent262",
        "--experimental-262k",
        "--reuse-existing",
        "--local-port",
        "8001",
    )

    assert result.returncode == 2
    assert "generated Pi settings are not a regular file" in result.stderr
    assert settings.is_symlink()
    assert target.read_bytes() == original


def test_default_pi_profile_does_not_change_http_idle_timeout(tmp_path: Path) -> None:
    home = tmp_path / "home"
    settings = home / ".pi" / "agent" / "settings.json"
    settings.parent.mkdir(parents=True)
    original = {"theme": "keep-me", "httpIdleTimeoutMs": 300_000}
    original_bytes = json.dumps(original).encode()
    settings.write_bytes(original_bytes)

    result = run_pi_launcher_to_remote_preflight(home)

    assert result.returncode == 17, result.stderr
    assert settings.read_bytes() == original_bytes
    assert "Pi HTTP idle timeout" not in result.stderr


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


def test_pi_config_qualification_sampling_changes_only_target_model_sampling(
    tmp_path: Path,
) -> None:
    destination = tmp_path / ".pi" / "agent" / "models.json"
    destination.parent.mkdir(parents=True)
    unrelated = {
        "customSetting": {"keep": True},
        "providers": {"existing": {"name": "keep-me", "models": []}},
    }
    destination.write_text(json.dumps(unrelated), encoding="utf-8")
    environment = os.environ.copy()
    environment["HOME"] = str(tmp_path)

    result = subprocess.run(
        [
            str(ROOT / "scripts" / "deploy-pi-models-config"),
            "--source",
            str(PI_DIR / "models.json"),
            "--qualification-greedy-sampling",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 0, result.stderr

    deployed = load_json(destination)
    tracked_provider = load_json(PI_DIR / "models.json")["providers"]["qwen-r9700"]
    qualified_provider = deployed["providers"]["qwen-r9700"]
    assert deployed["customSetting"] == unrelated["customSetting"]
    assert deployed["providers"]["existing"] == unrelated["providers"]["existing"]
    assert qualified_provider["models"][0]["samplingParams"] == {
        "temperature": 0,
        "top_p": 1,
        "top_k": 1,
    }

    tracked_without_sampling = json.loads(json.dumps(tracked_provider))
    qualified_without_sampling = json.loads(json.dumps(qualified_provider))
    tracked_without_sampling["models"][0].pop("samplingParams")
    qualified_without_sampling["models"][0].pop("samplingParams")
    assert qualified_without_sampling == tracked_without_sampling


def test_pi_config_qualification_sampling_refuses_changed_baseline(
    tmp_path: Path,
) -> None:
    source = tmp_path / "changed-models.json"
    changed = load_json(PI_DIR / "models.json")
    changed["providers"]["qwen-r9700"]["models"][0]["samplingParams"]["temperature"] = 0.7
    source.write_text(json.dumps(changed), encoding="utf-8")
    environment = os.environ.copy()
    environment["HOME"] = str(tmp_path / "home")

    result = subprocess.run(
        [
            str(ROOT / "scripts" / "deploy-pi-models-config"),
            "--source",
            str(source),
            "--qualification-greedy-sampling",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )
    assert result.returncode == 2
    assert "baseline is not the tracked 1.0/0.95/20 tuple" in result.stderr
    assert not (tmp_path / "home" / ".pi" / "agent" / "models.json").exists()


def test_pi_config_deployment_refuses_provider_conflict(tmp_path: Path) -> None:
    destination = tmp_path / ".pi" / "agent" / "models.json"
    destination.parent.mkdir(parents=True)
    original = {"providers": {"qwen-r9700": {"name": "user-owned"}}}
    destination.write_text(json.dumps(original), encoding="utf-8")

    result = run_deployer(tmp_path)
    assert result.returncode == 3
    assert "conflict" in result.stderr
    assert load_json(destination) == original


def test_pi_config_explicit_reconciliation_preserves_unrelated_state(
    tmp_path: Path,
) -> None:
    destination = tmp_path / ".pi" / "agent" / "models.json"
    destination.parent.mkdir(parents=True)
    original = {
        "customSetting": {"keep": True},
        "providers": {
            "qwen-r9700": {"name": "stale-generated-provider"},
            "existing": {"name": "keep-me", "models": []},
        },
    }
    destination.write_text(json.dumps(original), encoding="utf-8")
    environment = os.environ.copy()
    environment["HOME"] = str(tmp_path)

    result = subprocess.run(
        [
            str(ROOT / "scripts" / "deploy-pi-models-config"),
            "--source",
            str(PI_DIR / "models.json"),
            "--replace-provider",
        ],
        check=False,
        capture_output=True,
        text=True,
        env=environment,
    )

    assert result.returncode == 0, result.stderr
    assert "reconciled provider" in result.stdout
    deployed = load_json(destination)
    assert deployed["customSetting"] == original["customSetting"]
    assert deployed["providers"]["existing"] == original["providers"]["existing"]
    assert (
        deployed["providers"]["qwen-r9700"]
        == load_json(PI_DIR / "models.json")["providers"]["qwen-r9700"]
    )
