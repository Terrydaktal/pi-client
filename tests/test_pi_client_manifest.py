import json
import subprocess
import sys
from pathlib import Path

from pi_test_support import PiTestCase, ROOT

MANIFEST = Path("integrations/pi/client-manifest.json")


def inventory(root, *args):
    script = ROOT / "scripts/pi-client-inventory"
    return subprocess.run([sys.executable, str(script), "--root", str(root), *args],
                          capture_output=True, text=True, check=False)


class PiClientInventoryTests(PiTestCase):
    def test_shared_profile_exports_deterministic_bundle_without_models_or_generated_binaries(self) -> None:
        client_manifest = json.loads((ROOT / MANIFEST).read_bytes())
        first = inventory(ROOT)
        assert first.returncode == 0, first.stderr
        paths = json.loads(first.stdout)
        assert paths == sorted(set(paths))
        assert inventory(ROOT).stdout == first.stdout
        assert set(client_manifest["extensions"]) == set(client_manifest["opsecExtensions"])
        assert "scripts/pi_client_manifest.py" in paths
        assert "scripts/pi_client_restart.py" in paths
        assert "integrations/pi/qwen-cache-reuse-preview.mjs" in paths
        assert "integrations/pi/qwen-response-receipts.mjs" in paths
        assert "integrations/pi/qwen4-telemetry.ts" in paths
        assert "integrations/pi/qwen-native-telemetry.mjs" in paths
        assert all(f"integrations/pi/{name}" in paths for name in client_manifest["resources"])
        assert all(f"scripts/patch-pi-{name}" in paths for name in client_manifest["sdk"]["patchers"])
        assert all(f"scripts/{name}" in paths for name in client_manifest["patchHelpers"])
        assert not any("/models" in path or "/rust/target/" in path for path in paths)
        for profile, prompt in client_manifest["operatingPrompts"].items():
            installed = inventory(ROOT, "--profile", profile)
            assert installed.returncode == 0, installed.stderr
            extensions = client_manifest["desktopExtensions"] if profile == "desktop" else []
            assert json.loads(installed.stdout) == sorted([
                *paths, f"integrations/pi/{prompt}",
                *(f"integrations/pi/{name}" for name in extensions),
            ])

    def test_inventory_rejects_invalid_relative_paths_and_symlinks(self) -> None:
        tmp_path = self.temporary_directory()
        client_manifest = json.loads((ROOT / MANIFEST).read_bytes())
        manifest = tmp_path / MANIFEST
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps({**client_manifest, "resources": ["../../private"]}))
        rejected = inventory(tmp_path)
        assert rejected.returncode == 2 and "invalid" in rejected.stderr

        for bad_name in ("../desktop.md", client_manifest["operatingPrompts"]["opsec"]):
            prompts = {**client_manifest["operatingPrompts"], "desktop": bad_name}
            manifest.write_text(json.dumps({**client_manifest, "operatingPrompts": prompts}))
            rejected = inventory(tmp_path, "--profile", "desktop")
            assert rejected.returncode == 2 and "invalid" in rejected.stderr

        manifest.write_text(json.dumps(client_manifest))
        relative = MANIFEST.parent / client_manifest["resources"][-1]
        (tmp_path / relative).symlink_to(ROOT / relative)
        rejected = inventory(tmp_path)
        assert rejected.returncode == 2 and "linked Pi client file" in rejected.stderr
