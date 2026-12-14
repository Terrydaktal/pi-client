"""Real offline TUI restart, using an explicitly selected installed SDK."""
import json
import os
from pathlib import Path
import pty
import select
import socket
import subprocess
import tempfile
import time
import unittest
import uuid


@unittest.skipUnless(os.environ.get("PI_RESTART_CONTROL_TEST_ENTRY"), "explicit installed SDK required")
class RestartControlTui(unittest.TestCase):
    def test_external_request_exits_cleanly_and_saves_the_editor_without_keyboard_input(self):
        with tempfile.TemporaryDirectory(prefix="pi-ctrl-") as directory:
            root = Path(directory)
            request = root / "request.json"
            script = root / "supervisor.py"
            script.write_text("# fixture supervisor\n")
            session = root / "session.jsonl"
            session.write_text(json.dumps(dict(type="session", version=3, id=str(uuid.uuid4()),
                timestamp="2026-12-12T00:00:00.000Z", cwd=directory)) + "\n")
            (root / "models.json").write_text(json.dumps({"providers": {"fixture": {
                "baseUrl": "http://127.0.0.1:1/v1", "api": "openai-completions", "apiKey": "synthetic",
                "models": [{"id": "test", "name": "Test", "contextWindow": 32768,
                            "maxTokens": 4096, "input": ["text"], "reasoning": False}],
            }}}))
            environment = {**os.environ, "HOME": directory, "PI_CODING_AGENT_DIR": directory,
                           "TERM": "xterm-256color", "PI_OFFLINE": "1",
                           "QWEN_PI_RESTART_REQUEST": str(request),
                           "QWEN_PI_BUILD_PROFILE_FILES": json.dumps([str(script)])}
            master, slave = pty.openpty()
            extension = Path(__file__).resolve().parents[1] / "integrations/pi/qwen-client-commands.mjs"
            child = subprocess.Popen(["node", environment["PI_RESTART_CONTROL_TEST_ENTRY"],
                "--offline", "--no-context-files", "--no-extensions", "--no-skills",
                "--no-prompt-templates", "--no-themes", "--session", str(session),
                "--model", "fixture/test", "--extension", str(extension)],
                env=environment, cwd=directory, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            os.close(slave)
            output = bytearray()
            try:
                path = str(request) + ".sock"
                deadline = time.monotonic() + 10
                while not Path(path).exists() and child.poll() is None and time.monotonic() < deadline:
                    if select.select([master], [], [], 0.05)[0]:
                        try:
                            output.extend(os.read(master, 65536))
                        except OSError:
                            break
                self.assertTrue(Path(path).exists(), output.decode(errors="replace")[-3000:])

                def exchange(command):
                    with socket.socket(socket.AF_UNIX) as channel:
                        channel.settimeout(2)
                        channel.connect(path)
                        channel.sendall((json.dumps(command) + "\n").encode())
                        return json.loads(channel.makefile("rb").readline(4096))

                identity = exchange({"action": "probe"})
                self.assertEqual(identity["pid"], child.pid)
                # Simulate an unsent draft, not a command or a newline.
                os.write(master, b"unsent restart fixture")
                time.sleep(0.1)
                reply = exchange(dict(identity, action="restart"))
                while select.select([master], [], [], 0.1)[0]:
                    try:
                        output.extend(os.read(master, 65536))
                    except OSError:
                        break
                self.assertTrue(reply["ok"], (reply, output.decode(errors="replace")[-3000:]))
                self.assertEqual(child.wait(timeout=5), 0)
                saved = json.loads(request.read_text())
                self.assertEqual(saved["session"], identity["session"])
                self.assertEqual(saved["draft"], "unsent restart fixture")
            finally:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait()
                os.close(master)


if __name__ == "__main__":
    unittest.main()
