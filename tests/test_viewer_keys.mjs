import assert from "node:assert/strict";
import test from "node:test";
import { editorKeys } from "../integrations/pi/qwen-viewer-keys.mjs";

test("only a registered submitter detaches on /quit and /exit, even during a turn", () => {
  let text = "/quit";
  const detached = [];
  const ui = { getEditorText: () => text, setEditorText: (value) => { text = value; }, setStatus() {} };
  const ctx = { ui, isIdle: () => false, abort: () => assert.fail("turn interrupted") };
  const key = editorKeys(ctx, "pi-abc", (viewer) => detached.push(viewer));
  const enter = "\x1b[200~agent-enter:pi-abc:7:23\x1b[201~";
  for (const input of ["\r", "\x1b[200~/quit\x1b[201~", enter + "x", enter.replace("abc", "def")]) {
    assert.equal(key(input), undefined);
  }
  assert.equal(editorKeys(ctx)(enter), undefined);
  assert.equal(text, "/quit");
  assert.deepEqual(detached, []);
  assert.deepEqual(key(enter), { consume: true });
  assert.equal(text, "");
  text = " /exit ";
  assert.deepEqual(key(enter.replace("7:23", "9:25")), { consume: true });
  assert.equal(text, "");
  for (const draft of ["", "/reload", "/quit now", "something\n/quit"]) {
    text = draft;
    assert.deepEqual(key(enter), { data: "\r" });
    assert.equal(text, draft);
  }
  assert.deepEqual(detached, ["7:23", "9:25"]);
});

test("Ctrl+Shift+C clears any draft and detaches only the requesting viewer on an empty editor", () => {
  let text = "draft";
  const detached = [];
  let renders = 0;
  const ui = { getEditorText: () => text, setEditorText: (value) => { text = value; }, setStatus: () => renders++ };
  const key = editorKeys({ ui, isIdle: () => true }, "pi-abc",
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

test("a running turn takes priority over drafts and viewer detach until Pi reports idle", () => {
  let idle = false;
  let draft = "next question";
  const actions = [];
  const ctx = {
    ui: { getEditorText: () => draft, setEditorText: () => assert.fail("draft cleared") },
    isIdle: () => idle,
    abort: () => actions.push("abort"),
  };
  const key = editorKeys(ctx, "pi-abc", (viewer) => actions.push(viewer));
  const frame = "\x1b[200~agent-ctrl:pi-abc:1:20\x1b[201~";
  assert.equal(key(frame.replace("pi-abc", "pi-other")), undefined);
  assert.equal(key(frame + "more"), undefined);
  assert.deepEqual(key(frame), { consume: true });
  draft = "";
  assert.deepEqual(key(frame), { consume: true });
  assert.deepEqual(key("\x1b[99;6u"), { consume: true });
  assert.deepEqual(actions, ["abort", "abort", "abort"]);
  idle = true;
  key(frame);
  assert.deepEqual(actions.at(-1), "1:20");
});

test("direct terminals interrupt generation but keep Pi's idle key handling", () => {
  let idle = false;
  let aborts = 0;
  const key = editorKeys({ ui: {}, isIdle: () => idle, abort: () => aborts++ });
  assert.equal(key("c"), undefined);
  assert.deepEqual(key("\x03"), { consume: true });
  assert.deepEqual(key("\x1b[99;6u"), { consume: true });
  idle = true;
  assert.equal(key("\x03"), undefined);
  assert.equal(key("\x1b[99;6u"), undefined);
  assert.equal(aborts, 2);
});
