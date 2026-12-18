"""Version 1 of the aimgr SSH control protocol. Requires only Python's standard library."""

import hashlib
import json
import re
from pathlib import Path

SCHEMA = "urn:aimgr:control:v1"
HEX = re.compile(r"[0-9a-f]{64}\Z")
PI_BACKEND_SCHEMA = "coherence.pi.backend-lifecycle.v1"
PI_BACKEND_PROFILES = Path("integrations/pi/backend-lifecycle.json")
LEGACY_ADAPTER = "radiance-legacy"
FLEET_ADAPTER = "systemd-fleet"


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def release():
    manifest = json.loads(Path(__file__).with_name("aimgr-v1.json").read_bytes())
    if manifest.get("schema") != "urn:aimgr:release:v1":
        raise ValueError("unsupported aimgr release manifest")
    return manifest["qwen38"]


def request(profiles, action, target, **options):
    pins = release()
    legacy = next(row for row in profiles.values() if row["adapter"] == LEGACY_ADAPTER)
    if legacy.get("model", pins["model"]) != pins["model"]:
        raise ValueError("unexpected legacy model")
    pins["legacy_label"] = legacy["label"]
    pins["managed_services"] = [row for row in profiles.values() if row["adapter"] == FLEET_ADAPTER]
    return json.dumps({
        "schema": SCHEMA, "action": action, "target": target,
        "contract": digest(pins), "profiles": digest(profiles), **options,
    })


def pi_backend_profiles(root: Path) -> dict:
    """Read the local profile inventory shared by the client and GPU controller."""
    return read_backend_profiles(root / PI_BACKEND_PROFILES)


def read_backend_profiles(path: Path) -> dict:
    if not path.is_file() or path.stat().st_size > 64 * 1024:
        raise ValueError(f"invalid Pi backend profiles file: {path}")

    def unique_pairs(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError("duplicate Pi backend profile field")
        return fields

    manifest = json.loads(path.read_bytes(), object_pairs_hook=unique_pairs)
    if not isinstance(manifest, dict) or manifest.get("schema") != PI_BACKEND_SCHEMA:
        raise ValueError("unexpected Pi backend profiles schema")
    rows = manifest.get("backends")
    if not isinstance(rows, dict) or not rows:
        raise ValueError("missing Pi backend profiles")

    def matches(row, field, pattern):
        value = row.get(field)
        return isinstance(value, str) and re.fullmatch(pattern, value) is not None

    unique = {field: set() for field in ("provider", "unit", "container", "port", "localPort")}
    legacy_count = 0
    for name, row in rows.items():
        if (
            not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", name)
            or name in {"current", "profiles"}
            or not isinstance(row, dict)
            or not matches(row, "provider", r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
            or not matches(row, "label", r"[ -~]{1,80}")
            or ("model" in row and not matches(row, "model", r"[A-Za-z0-9][A-Za-z0-9_./:@-]{0,255}"))
            or ("modelFile" in row and not matches(row, "modelFile", r"[A-Za-z0-9][A-Za-z0-9_.-]{0,100}\.json"))
            or ("progressLabel" in row and not matches(row, "progressLabel", r"[ -~]{1,40}"))
            or ("preserveThinking" in row and type(row["preserveThinking"]) is not bool)
        ):
            raise ValueError(f"invalid Pi backend profile: {name!r}")
        if row.get("adapter") == FLEET_ADAPTER:
            if (
                "model" not in row
                or not matches(row, "unit", r"[A-Za-z0-9][A-Za-z0-9_.@-]{0,100}\.service")
                or not matches(row, "container", r"[A-Za-z0-9][A-Za-z0-9_.-]{0,100}")
                or not matches(row, "image", HEX)
                or ("release" in row and not matches(row, "release", r"[A-Za-z0-9][A-Za-z0-9_.-]{0,100}"))
                or ("contextWindow" in row and (
                    type(row["contextWindow"]) is not int or not 1 <= row["contextWindow"] < 2**31
                ))
                or any(type(row.get(key)) is not int or not 1 <= row[key] <= 65535 for key in ("port", "localPort"))
            ):
                raise ValueError(f"invalid systemd fleet profile: {name}")
        elif row.get("adapter") == LEGACY_ADAPTER:
            if row.keys() & {"unit", "container", "image", "port", "localPort", "release", "contextWindow"}:
                raise ValueError(f"unexpected systemd fleet fields in legacy Pi backend: {name}")
            legacy_count += 1
        else:
            raise ValueError(f"unknown Pi backend adapter: {name}")
        for field, values in unique.items():
            if field in row:
                if row[field] in values:
                    raise ValueError(f"duplicate Pi backend {field}: {row[field]}")
                values.add(row[field])
    if legacy_count != 1:
        raise ValueError("Pi backend profiles require exactly one legacy controller")
    return manifest
