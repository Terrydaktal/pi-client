import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const sdk = process.env.QWEN_TEST_PI_ROOT ??
  join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const tuiModule = join(sdk, "pi-tui/dist/index.js");

test("a stalled Linux terminal keeps input responsive and receives ordered frames on drain", {
  skip: process.platform !== "linux" || !existsSync(tuiModule),
}, () => {
  const fixture = String.raw`
import { ProcessTerminal, Text, TuiMainScreen } from ${JSON.stringify(pathToFileURL(tuiModule).href)};
import { setTimeout as sleep } from "node:timers/promises";
const tty = new ProcessTerminal();
const ui = new TuiMainScreen(tty);
const signal = (message) => process.stderr.write(message + "\n");
const write = tty.write.bind(tty);
tty.write = (data) => {
  if (data.includes("APPENDED_0000_")) signal("append-frame:" + Buffer.byteLength(data));
  return write(data);
};
let typed = "", escaped = false, revision = 0;
const editor = {
  invalidate() {},
  render() { return ["EDITOR_" + typed + "_" + Number(escaped) + "_REV_" + revision]; },
  handleInput(data) {
    if (data === "x") {
      typed += data;
      signal("typed");
    } else if (data === "\x1b") {
      escaped = true;
      signal("escaped");
    } else if (data === "w") {
      history.setText(historyRows + "\n" + appendRows);
    } else if (data === "q") {
      tty.write("FINAL_WRITE_START" + "#".repeat(65536) + "FINAL_WRITE_END");
      ui.stop();
      Promise.resolve(tty.waitForOutput()).then((drained) => process.exit(drained === false ? 1 : 0));
    }
  },
};
const historyRows = Array.from({ length: 2048 }, (_, i) =>
  "SCROLLBACK_" + i.toString().padStart(4, "0") + "_" + "*".repeat(56)).join("\n");
const appendRows = Array.from({ length: 512 }, (_, i) =>
  "APPENDED_" + i.toString().padStart(4, "0") + "_" + "*".repeat(56)).join("\n");
const history = new Text(historyRows, 0, 0);
ui.outputDeferredRoot = history;
ui.addChild(history);
ui.addChild(editor);
ui.setFocus(editor);
ui.start();
ui.renderNow();
signal("queued:" + process.stdout.writableLength);
tty.waitForOutput(100).then((drained) => signal("stalled:" + (drained === false)));
for (let i = 1; i <= 10; i++) {
  await sleep(15);
  revision = i;
  ui.requestRender();
}
signal("ordinary updates done");
`;
  const driver = String.raw`
import errno, fcntl, os, pty, select, struct, subprocess, sys, termios, time

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 106, 0, 0))
env = dict(os.environ, TERM="xterm-256color", PI_TUI_ESC_TIMEOUT="10")
child = subprocess.Popen(
    [sys.argv[1], "--input-type=module", "--eval", sys.argv[2]],
    stdin=slave, stdout=slave, stderr=subprocess.PIPE, env=env, start_new_session=True,
)
os.close(slave)
control = bytearray()
output = bytearray()

def receive(expected):
    deadline = time.monotonic() + 4
    while expected not in control:
        left = deadline - time.monotonic()
        assert left > 0 and select.select([child.stderr], [], [], left)[0], control
        data = os.read(child.stderr.fileno(), 8192)
        assert data, control
        control.extend(data)

def read_output(deadline):
    left = deadline - time.monotonic()
    assert left > 0 and select.select([master], [], [], left)[0], bytes(output[-200:])
    try:
        return os.read(master, 65536)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        return b""

try:
    # Leave the PTY output unread until it is full and both inputs are handled.
    receive(b"queued:")
    depth = int(control.split(b"queued:", 1)[1].splitlines()[0])
    assert depth > 65536, depth
    os.write(master, b"x")
    receive(b"typed\n")
    os.write(master, b"\x1b")
    receive(b"escaped\n")
    receive(b"ordinary updates done\n")
    receive(b"stalled:true\n")
    final = b"EDITOR_x_1_REV_10"
    deadline = time.monotonic() + 4
    while final not in output:
        chunk = read_output(deadline)
        assert chunk, bytes(output[-200:])
        output.extend(chunk)
    os.write(master, b"w")
    receive(b"append-frame:")
    append_size = int(control.split(b"append-frame:", 1)[1].splitlines()[0])
    assert append_size < 12288, append_size
    while b"APPENDED_0000_" not in output:
        chunk = read_output(deadline)
        assert chunk, bytes(output[-200:])
        output.extend(chunk)
    assert b"APPENDED_0511_" not in output, "append was not paced after backpressure"
    os.write(master, b"q")
    while chunk := read_output(deadline):
        output.extend(chunk)
    assert child.wait(timeout=2) == 0, control
    sys.stdout.buffer.write(output)
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
`;
  const output = execFileSync("python3", ["-c", driver, process.execPath, fixture], {
    encoding: "utf8", timeout: 15000,
  });
  assert.equal(output.match(/SCROLLBACK_\d{4}/g)?.length, 2048);
  assert.ok(!output.includes("\x1b[3J"));
  assert.ok(output.includes("SCROLLBACK_0000_"));
  assert.ok(output.includes("SCROLLBACK_2047_"));
  assert.ok(output.indexOf("EDITOR_x_1_REV_10") > output.indexOf("SCROLLBACK_2047_"));
  const typed = /EDITOR_x_0_REV_\d+/.exec(output);
  const escaped = /EDITOR_x_1_REV_(?!10)\d+/.exec(output);
  assert.ok(typed && escaped && typed.index < escaped.index);
  assert.equal(output.match(/APPENDED_\d{4}/g)?.length, 512);
  assert.match(output, /FINAL_WRITE_START#+FINAL_WRITE_END/);
  assert.ok(output.indexOf("APPENDED_0511_") < output.lastIndexOf("\x1b[?2004l"));
});
