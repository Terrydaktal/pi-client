"""Load the shared Coherence Pi client inventory."""

import json
from pathlib import Path
import re
import sys


CLIENT_DIR = Path("integrations/pi")
MANIFEST = CLIENT_DIR / "client-manifest.json"
PACKAGE = "@earendil-works/pi-coding-agent"
SCHEMA = "coherence.pi.client.v1"
PATH = re.compile(r"[\w-][\w.-]*(?:/[\w-][\w.-]*)*", re.ASCII)


def names(values, *, directories=False):
    if not isinstance(values, list) or not all(
        isinstance(value, str)
        and PATH.fullmatch(value)
        and (directories or "/" not in value)
        for value in values
    ) or len(values) != len(set(values)):
        raise ValueError("invalid or duplicate Pi client inventory path")
    return values


def load_client_manifest(root):
    path = root / MANIFEST
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 64 * 1024:
        raise ValueError(f"invalid Pi client manifest file: {path}")
    manifest = json.loads(path.read_bytes())
    if not isinstance(manifest, dict) or manifest.get("schema") != SCHEMA:
        raise ValueError("unexpected Pi client manifest schema")
    if "windowsSshTools" in manifest and manifest["windowsSshTools"] is not True:
        raise ValueError("invalid Windows SSH tools dependency flag")
    sdk = manifest.get("sdk")
    if not isinstance(sdk, dict) or sdk.get("package") != PACKAGE or not all(
        re.fullmatch(pattern, sdk.get(key, "")) if isinstance(sdk.get(key), str) else False
        for key, pattern in (
            ("version", r"\d+\.\d+\.\d+"),
            ("tag", r"v\d+\.\d+\.\d+"),
            ("commit", r"[0-9a-f]{40}"),
            ("integrity", r"sha512-[A-Za-z0-9+/]{86}=="),
            ("repository", r"https://github\.com/[\w.-]+/[\w.-]+\.git"),
        )
    ) or sdk["tag"] != f'v{sdk["version"]}':
        raise ValueError("invalid Pi client SDK pin")
    if sdk.get("entryPoint", "dist/cli.js") not in ("dist/cli.js", "dist/bundle/cli.js"):
        raise ValueError("invalid Pi SDK entry point")
    if "workspacePackages" in sdk:
        packages = names(sdk["workspacePackages"])
        if "pi-coding-agent" not in packages or not all(re.fullmatch(r"pi-[a-z0-9-]+", name) for name in packages):
            raise ValueError("invalid Pi SDK package inventory")
    patchers = names(sdk.get("patchers"))
    if not all(re.fullmatch(r"[a-z0-9-]+", name) for name in patchers):
        raise ValueError("invalid Pi client patch list")
    for field in ("extensions", "opsecExtensions", "providerHelpers", "resources"):
        names(manifest.get(field), directories=True)
    desktop_extensions = names(manifest.get("desktopExtensions", []))
    if set(desktop_extensions).intersection(manifest["extensions"]):
        raise ValueError("duplicate shared and desktop Pi extension")
    prompts = manifest.get("operatingPrompts")
    if not isinstance(prompts, dict) or prompts.keys() != {"desktop", "opsec"}:
        raise ValueError("Pi client manifest requires desktop and Opsec operating prompts")
    prompt_paths = names(list(prompts.values()), directories=True)
    if not all(re.fullmatch(r"prompts/[a-z0-9-]+\.md", name) for name in prompt_paths):
        raise ValueError("invalid Pi operating prompt path")
    if set(prompt_paths).intersection(manifest["resources"]):
        raise ValueError("Pi operating prompts must be profile-specific")
    if not manifest["extensions"] or set(manifest["extensions"]) != set(manifest["opsecExtensions"]):
        raise ValueError("Pi host and Opsec profiles have different shared extensions")
    names(manifest.get("patchHelpers"))
    return manifest


def patch_sources(manifest):
    return [Path("scripts") / f"patch-pi-{name}" for name in manifest["sdk"]["patchers"]] + [
        Path("scripts") / name for name in manifest["patchHelpers"]
    ]


if __name__ == "__main__":
    try:
        print(json.dumps(load_client_manifest(Path(sys.argv[1]))))
    except (OSError, ValueError) as error:
        print(f"pi-client-manifest: {error}", file=sys.stderr)
        raise SystemExit(2)
