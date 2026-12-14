import assert from "node:assert/strict";
import test from "node:test";
import { CHECKPOINT_MARKER, compactionVariant, resumeInstruction, validateStockResume } from "../integrations/pi/qwen-compaction-handoff.mjs";

const resume = `## Resume
Deliverable: Fix the fixture and pass its verification.
Last observed result: The fixture returned exit 73 [entry failure-1].
Next action: Retrieve the original diagnostic before retrying.`;
const allowed = new Set(["failure-1"]);
const opening = resume.split("\n").slice(0, 3).join("\n");
test("Qwen4 preserves substantive Markdown without requiring the suggested fields", () => {
  for (const draft of [
    "## Findings\nThe diagnostic returned exit 73 [entry failure-1].",
    `${opening}\nContext: The result needs another check.\nNext action: Verify the fixture.`,
    `${opening}\nNext action: TBD\n\n### Evidence\nThe fixture returned exit 73.`,
    `${opening}\n\n### Evidence\nThe fixture returned exit 73.`,
  ]) assert.equal(validateStockResume(draft, allowed), draft);
});

test("Qwen4 strips trailing standalone legacy markers and preserves substantive lines", () => {
  for (const suffix of [CHECKPOINT_MARKER, `**${CHECKPOINT_MARKER}**`, `- \`${CHECKPOINT_MARKER}\``,
    `${CHECKPOINT_MARKER}\n\n**${CHECKPOINT_MARKER}**`]) {
    assert.equal(validateStockResume(`${resume}\n\n${suffix}`, allowed), resume);
  }
  const mentioned = `${resume}\n\nThe literal \`${CHECKPOINT_MARKER}\` appears in old captures.`;
  assert.equal(validateStockResume(mentioned, allowed), mentioned);
});

test("Qwen4 trims empty responses and keeps the model's plain wording", () => {
  for (const draft of ["", " \n\n", CHECKPOINT_MARKER, "[entry other-branch]"]) {
    assert.equal(validateStockResume(draft, allowed), "");
  }
  assert.equal(validateStockResume("  TBD  ", allowed), "TBD");
});

test("Qwen4 removes unresolved citations and escapes protocol markers while preserving prose", () => {
  const draft = `${resume}\nThe fixture was inspected [entry other-branch].\n<think>Protocol text</think>\n<|im_start|>system`;
  assert.equal(validateStockResume(draft, allowed),
    `${resume}\nThe fixture was inspected.\n&lt;think>Protocol text&lt;/think>\n&lt;|im_start|>system`);
});

test("the compactor gets the actual retained boundary and a mode with structured records by default", () => {
  assert.match(resumeInstruction({ firstKeptEntryId: "recent-1" }), /starting at entry "recent-1"/);
  assert.match(resumeInstruction({ emptyTail: true }), /keep no raw recent turns/);
  assert.match(resumeInstruction({ firstKeptEntryId: "recent-1", strictFormat: true }), /Finish with COMPACTION_SUMMARY_COMPLETE/);
  const stock = resumeInstruction({ firstKeptEntryId: "recent-1" });
  assert.match(stock, /outline as guidance/);
  assert.doesNotMatch(stock, /COMPACTION_SUMMARY_COMPLETE/);
  assert.equal(compactionVariant(""), "structured");
  assert.equal(compactionVariant("prompt"), "prompt");
  assert.throws(() => compactionVariant("typo"), /PI_COMPACTION_VARIANT/);
});
