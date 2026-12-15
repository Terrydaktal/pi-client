import assert from "node:assert/strict";
import test from "node:test";
import { editorKeys } from "../integrations/pi/qwen-viewer-keys.mjs";

test("Ctrl+Shift+C clears any draft and detaches only the requesting viewer on an empty editor", () => {
  let text = "draft";
  const detached = [];
  let renders = 0;
  const key = editorKeys({ getEditorText: () => text, setEditorText: (value) => { text = value; }, setStatus: () => renders++ }, "pi-abc",
    (viewer) => detached.push(viewer));
  const interrupt = (viewer) => key("\x1b[200~agent-ctrl:pi-abc:" + viewer + "\x1b[201~");
  assert.equal(key("\x03"), undefined);
  assert.equal(key("\x1b[200~agent-ctrl:pi-bad:1:20\x1b[201~"), undefined);
  assert.equal(text, "draft");
  assert.deepEqual(interrupt("1:20"), { consume: true });
  assert.equal(text, "");
  assert.deepEqual(detached, []);
  for (const draft of ["new draft", "  ", "line one\nline two"]) {
    text = draft;
    interrupt("1:20");
    assert.equal(text, "");
    assert.deepEqual(detached, []);
  }
  interrupt("2:21");
  assert.deepEqual(detached, ["2:21"]);
  assert.equal(renders, 4);
  text = "untagged";
  key("\x1b[99;6u");
  assert.equal(text, "");
  key("\x1b[99;6u");
  assert.deepEqual(detached, ["2:21"]);
});
