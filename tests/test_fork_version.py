import json
import os
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/fork_version.py"


class ForkVersionTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temporary = Path(temporary.name)
        self.source = self.temporary / "export"
        self.source.mkdir()
        (self.source / "FORK-VERSION").write_text("1.8.0-fork1.4.0\n")
        self.counter = self.temporary / "counter/build-number"
        self.environment = {**os.environ, "BUILD_COUNTER_FILE": str(self.counter)}
        self.write_identity("a" * 40)

    def write_identity(self, commit, dirty=False):
        info = {"source_version": "1.8.0-fork1.4.9", "source_commit": commit, "dirty": dirty}
        (self.source / "SOURCE-VERSION.json").write_text(json.dumps(info))

    def cli(self, *args, check=True):
        return subprocess.run(
            [sys.executable, SCRIPT, "--root", self.source, *args],
            capture_output=True, text=True, check=check, env=self.environment, timeout=15,
        )

    def reserve(self, name):
        output = self.temporary / name
        stamp = json.loads(self.cli("reserve", "--output", output).stdout)
        self.assertEqual(json.loads((output / "BUILD-VERSION.json").read_text()), stamp)
        self.assertEqual((output / "BUILD-VERSION").read_text().strip(), stamp["build_version"])
        return stamp

    def test_sdk_pin_and_recorded_counters_match_the_fork_inputs(self):
        sdk = json.loads((ROOT / "integrations/pi/client-manifest.json").read_text())["sdk"]
        ledger = json.loads((ROOT / "FORK-HISTORY.json").read_text())
        self.assertEqual((ROOT / "FORK-BASE").read_text().strip(), sdk["commit"])
        rebases = ledger["initial_rebases"] + sum(e["kind"] == "rebase" for e in ledger["events"])
        rewrites = ledger["initial_history_rewrites"] + sum(e["kind"] == "history-rewrite" for e in ledger["events"])
        self.assertEqual((ROOT / "FORK-VERSION").read_text().strip(), f"{sdk['version']}-fork{rebases}.{rewrites}.0")

    def test_source_queries_are_read_only_and_parallel_builds_reserve_unique_numbers(self):
        for _ in range(2):
            self.assertEqual(self.cli("source", "--format", "commit").stdout.strip(), "a" * 40)
        self.assertFalse(self.counter.parent.exists())
        with ThreadPoolExecutor(max_workers=4) as pool:
            stamps = list(pool.map(self.reserve, [f"stage-{i}" for i in range(8)]))
        self.assertEqual(sorted(s["build_number"] for s in stamps), list(range(8)))
        self.assertTrue(all(s["build_version"] == f"1.8.0-fork1.4.9-{s['build_number']}" for s in stamps))

    def test_build_sequence_follows_full_commit_across_amendment_and_dirty_rebuild(self):
        self.assertEqual(self.reserve("first")["build_number"], 0)
        self.write_identity("b" * 40)
        self.assertEqual(self.reserve("amended")["build_number"], 0)
        self.write_identity("a" * 40, dirty=True)
        self.assertEqual(self.reserve("dirty")["build_number"], 1)
        self.write_identity("a" * 40)
        self.assertEqual(self.reserve("retry")["build_number"], 2)

    def test_inconsistent_export_and_damaged_counter_fail_without_reusing_a_number(self):
        self.reserve("first")
        (self.source / "SOURCE-COMMIT").write_text("b" * 40)
        (self.source / "SOURCE-VERSION").write_text("1.8.0-fork1.4.9+g" + "b" * 12)
        self.assertNotEqual(self.cli("reserve", "--output", self.temporary / "failed", check=False).returncode, 0)
        self.assertEqual(self.counter.read_text(), "1\n")
        (self.source / "SOURCE-COMMIT").unlink()
        (self.source / "SOURCE-VERSION").unlink()
        state = self.counter.with_name("build-number.versions.json")
        state.write_text("broken")
        self.assertNotEqual(self.cli("reserve", "--output", self.temporary / "failed", check=False).returncode, 0)
        self.assertEqual(state.read_text(), "broken")
        self.assertFalse((self.temporary / "failed").exists())


if __name__ == "__main__":
    unittest.main()
