"""Render managed native Radiance configurations and check them against Pi's shared policy."""

import argparse
import sys
from pathlib import Path

import yaml
from check_pi_fleet_config import check_config, json_mapping

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from qwen_r9700_lab.radiance_backend import (
    FLEET_ADAPTER,
    pi_backend_profiles,
)

RADIANCE = Path("llm")
POLICY = RADIANCE / "shared/pi-fleet-policy.json"
CLIENT_MODELS = Path("integrations/pi")
# Extend this list when a backend needs another model or hardware tuning parameter.
TUNABLE = {
    "model",
    "tp",
    "kv-cache-dtype",
    "kv-resident",
    "max-model-len",
    "draft-window",
    "draft-fixed-greedy",
    "prefix-cache-mib",
    "checkpoint-slots",
    "checkpoint-draft-window-ram",
    "checkpoint-response-end",
    "prefix-cache-disk-dir",
    "prefix-cache-disk-gib",
    "prefix-cache-disk-ckpt-gib",
    "prefix-cache-disk-keep-free-gib",
    "gpu-headroom-mib",
    "load-timeout",
}


def fleet_entry(root, backend):
    entry = pi_backend_profiles(root)["backends"].get(backend)
    if not entry or entry["adapter"] != FLEET_ADAPTER:
        raise ValueError(f"{backend!r} is not a registered native Pi fleet")
    return entry


def profile_directory(root, backend):
    return root / RADIANCE / backend


def check_client_model(root, backend, entry, context_window):
    if not entry.get("modelFile"):
        raise ValueError(f"{backend}: missing Pi modelFile")
    if type(context_window) is not int or context_window <= 0 or entry.get("contextWindow") != context_window:
        raise ValueError(f"{backend}: worker max-model-len must match the registered contextWindow")
    providers = json_mapping(root / CLIENT_MODELS / entry["modelFile"]).get("providers")
    provider = providers.get(entry["provider"]) if isinstance(providers, dict) else None
    url = f"http://127.0.0.1:{entry['localPort']}/v1"
    if not isinstance(provider, dict) or provider.get("api") != "openai-completions" or provider.get("baseUrl") != url:
        raise ValueError(f"{backend}: invalid Pi provider or endpoint in modelFile")
    models = provider.get("models")
    if not isinstance(models, list) or len(models) != 1 or not isinstance(models[0], dict):
        raise ValueError(f"{backend}: Pi provider must declare one managed model")
    model = models[0]
    maximum = model.get("maxTokens")
    if model.get("id") != entry["model"] or type(model.get("contextWindow")) is not int or model["contextWindow"] != context_window:
        raise ValueError(f"{backend}: Pi model ID or contextWindow differs from the worker profile")
    if type(maximum) is not int or not 0 < maximum <= context_window:
        raise ValueError(f"{backend}: Pi maxTokens must fit within contextWindow")


def render_profile(root, backend):
    entry = fleet_entry(root, backend)
    policy = json_mapping(root / POLICY)
    settings = json_mapping(profile_directory(root, backend) / "model-settings.json")
    for key in settings:
        if key in policy:
            raise ValueError(f"{backend}: {key} belongs to the shared Pi fleet policy")
        if key not in TUNABLE:
            raise ValueError(f"{backend}: unknown model setting {key!r}")
    for key in ("model", "gpu-headroom-mib", "load-timeout"):
        if key not in settings:
            raise ValueError(f"{backend}: missing model setting {key!r}")
    check_client_model(root, backend, entry, settings.get("max-model-len"))
    return {
        "server": {"host": "127.0.0.1", "port": entry["port"]},
        "memory": {"gpu-headroom-mib": settings.pop("gpu-headroom-mib")},
        "scheduler": {"load-timeout": settings.pop("load-timeout")},
        "defaults": policy,
        "models": {entry["model"]: settings},
    }


def check_profiles(root):
    for backend, entry in pi_backend_profiles(root)["backends"].items():
        if entry["adapter"] != FLEET_ADAPTER:
            continue
        expected = yaml.safe_dump(
            render_profile(root, backend), sort_keys=False, allow_unicode=True
        )
        path = profile_directory(root, backend) / "radiance.yaml"
        if path.read_text() != expected:
            raise ValueError(
                f"{path} differs from the shared policy or model settings; regenerate with render {backend}"
            )


def check_deployment(root, backend, document):
    """Check effective values on the GPU, including older flattened deployment files."""
    entry = fleet_entry(root, backend)
    policy = json_mapping(root / POLICY)
    check_config(document, policy, source=backend, model=entry["model"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser(
        "render", help="write the registered backend's Radiance YAML to stdout"
    ).add_argument("backend")
    check = sub.add_parser(
        "check",
        help="check all generated files, or check a deployed file (use - for stdin)",
    )
    check.add_argument("backend", nargs="?")
    check.add_argument("file", nargs="?")
    args = parser.parse_args()
    try:
        if args.command == "render":
            sys.stdout.write(
                yaml.safe_dump(
                    render_profile(ROOT, args.backend),
                    sort_keys=False,
                    allow_unicode=True,
                )
            )
        elif args.backend is None:
            check_profiles(ROOT)
        elif args.file is None:
            parser.error("checking a deployment requires BACKEND FILE")
        else:
            document = (
                sys.stdin.read() if args.file == "-" else Path(args.file).read_text()
            )
            check_deployment(ROOT, args.backend, document)
    except (OSError, TypeError, ValueError, yaml.YAMLError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
