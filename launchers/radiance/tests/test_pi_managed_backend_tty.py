"""Exercise the managed startup gate through the real interactive Pi editor."""

from __future__ import annotations

import fcntl
import json
import os
import pty
import re
import select
import struct
import subprocess
import termios
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest

RUNTIME = Path(os.environ.get("QWEN_TEST_PI_RUNTIME", Path.home() / ".local/share/qwen-r9700/pi/0.84.2"))
SDK = Path(os.environ.get("QWEN_TEST_PI_ROOT", RUNTIME / "node_modules/@earendil-works"))
DIST = SDK / "pi-coding-agent/dist"
CLI = DIST / "cli.js"
EDITOR = DIST / "modes/interactive/interactive-mode.js"
PATCHED = CLI.is_file() and EDITOR.is_file() and b"async waitForManagedBackend(text)" in EDITOR.read_bytes()
ANSI = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))")


@pytest.mark.skipif(not PATCHED, reason="Pi managed backend editor patch is not installed")
@pytest.mark.parametrize("initial_prompt", [False, True], ids=["editor", "launcher-argument"])
def test_waiting_editor_cancels_before_submission_and_releases_only_one_prompt(tmp_path, initial_prompt):
    posted = []

    class SyntheticCompletions(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.path == "/v1/chat/completions"
            posted.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            frames = [
                {"choices": [{"index": 0, "delta": {"role": "assistant", "content": "Synthetic response"}}]},
                {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
                {"choices": [], "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}},
            ]
            body = "".join(f"data: {json.dumps({'id': 'synthetic-reply', **frame})}\n\n" for frame in frames)
            body = (body + "data: [DONE]\n\n").encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    agent = tmp_path / "agent"
    agent.mkdir()
    session = tmp_path / "synthetic.jsonl"
    session.write_text(json.dumps({
        "type": "session", "version": 3, "id": "synthetic-backend-pty",
        "timestamp": "2026-01-01T00:00:00.000Z", "cwd": str(tmp_path),
    }) + "\n")
    (agent / "settings.json").write_text(json.dumps({
        "quietStartup": True, "compaction": {"enabled": False}, "retry": {"enabled": False},
    }))
    extension = tmp_path / "fixture.mjs"
    extension.write_text("""
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export default function fixture(pi) {
    let attempts = 0;
    const note = (value) => appendFileSync("trace", `${value}\\n`);
    globalThis[Symbol.for("coherence.pi.managed-backend")] = {
        supports: (model) => model?.provider === "synthetic-pty" && model.id === "synthetic-model",
        async preparePrompt(_model, signal) {
            const attempt = ++attempts;
            note(`waiting ${attempt}`);
            signal.addEventListener("abort", () => note(`aborted ${attempt}`), { once: true });
            // Intentionally resolve after abort to exercise the editor's final abort check.
            while (Number(readFileSync("ready", "utf8")) < attempt) await delay(10);
            note(`released ${attempt}`);
        },
    };
    pi.on("session_start", (_event, ctx) => ctx.ui.setStatus("test", "Synthetic editor ready"));
    pi.on("agent_start", () => note("agent started"));
    pi.on("agent_end", () => note("agent ended"));
}
""", encoding="utf-8")
    readiness = tmp_path / "ready"
    readiness.write_text("0")
    trace = tmp_path / "trace"
    trace.touch()
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("QWEN_PI_", "QWEN_RADIANCE_")) and key not in {"TMUX", "TMUX_PANE"}}
    env.update(PI_CODING_AGENT_DIR=str(agent), PI_OFFLINE="1", TERM="xterm-256color")

    with ThreadingHTTPServer(("127.0.0.1", 0), SyntheticCompletions) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        (agent / "models.json").write_text(json.dumps({"providers": {"synthetic-pty": {
            "api": "openai-completions", "apiKey": "synthetic", "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "models": [{"id": "synthetic-model", "name": "Synthetic", "reasoning": False, "input": ["text"],
                        "contextWindow": 32000, "maxTokens": 4096,
                        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}],
        }}}))
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 110, 0, 0))
        command = ["node", str(CLI), "--session", str(session), "--model", "synthetic-pty/synthetic-model",
                   "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes",
                   "--extension", str(extension)]
        if initial_prompt:
            command.append("Synthetic cancelled prompt")
        try:
            process = subprocess.Popen(command, cwd=tmp_path, env=env, stdin=slave, stdout=slave, stderr=slave,
                                       start_new_session=True)
        finally:
            os.close(slave)
        output = bytearray()

        def wait_until(predicate, description):
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and process.poll() is None:
                if predicate():
                    return
                if select.select([master], [], [], 0.05)[0]:
                    try:
                        output.extend(os.read(master, 65536))
                    except OSError:
                        break
            assert predicate(), (f"Missing {description}, trace={trace.read_text()!r}\n"
                                 + ANSI.sub(b"", output[-6000:]).decode("utf-8", "replace"))

        def wait_for_text(word, since=0):
            # The footer wraps at different words as the test directory length varies.
            wait_until(lambda: word.encode() in b" ".join(ANSI.sub(b"", output[since:]).split()), word)

        def wait_for_trace(event):
            wait_until(lambda: event in trace.read_text().splitlines(), event)

        try:
            wait_for_text("Synthetic editor ready")
            cursor = 0 if initial_prompt else len(output)
            if not initial_prompt:
                os.write(master, b"Synthetic cancelled prompt\r")
            wait_for_trace("waiting 1")
            wait_for_text("Waiting for backend · Esc to cancel", cursor)
            wait_for_text("Synthetic cancelled prompt", cursor)
            assert not posted and "agent started" not in trace.read_text()
            assert "Synthetic cancelled prompt" not in session.read_text()

            os.write(master, b"\x1b")
            wait_for_trace("aborted 1")
            readiness.write_text("1")
            wait_for_trace("released 1")
            # Clear the restored draft before typing the prompt we intend to send.
            os.write(master, b"\x15Synthetic accepted prompt\r")
            wait_for_trace("waiting 2")
            assert not posted and "agent started" not in trace.read_text()
            os.write(master, b"Synthetic second draft\r")
            wait_for_text("Synthetic second draft", cursor)
            readiness.write_text("2")
            wait_for_trace("agent ended")
            wait_for_text("Synthetic response")
            os.write(master, b"\x15/quit\r")
            assert process.wait(timeout=5) == 0
            assert len(posted) == 1
            assert [row["content"] for row in posted[0]["messages"] if row["role"] == "user"] == [
                [{"type": "text", "text": "Synthetic accepted prompt"}],
            ]
            assert trace.read_text().splitlines() == [
                "waiting 1", "aborted 1", "released 1", "waiting 2", "released 2", "agent started", "agent ended",
            ]
            transcript = session.read_text()
            assert "Synthetic accepted prompt" in transcript
            assert "Synthetic cancelled prompt" not in transcript
            assert "Synthetic second draft" not in transcript
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=3)
            os.close(master)
            server.shutdown()
            thread.join(timeout=3)
