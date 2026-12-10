import assert from "node:assert/strict";
import test from "node:test";
import { CHECKPOINT_MARKER, compactionVariant, resumeInstruction, resumeRepair, stockResumeValidation, validateResume } from "../integrations/pi/qwen-compaction-handoff.mjs";

const resume = `## Resume
Deliverable: Fix the fixture and pass its verification.
Last observed result: The fixture returned exit 73 [entry failure-1].
Next action: Retrieve the original diagnostic before retrying.`;
const allowed = new Set(["failure-1"]);
const opening = resume.split("\n").slice(0, 3).join("\n");
const checkpoint = (body) => `${body}\n${CHECKPOINT_MARKER}`;

test("a checkpoint must contain an actionable opening and refer to known sources", () => {
  const validate = (body) => validateResume(checkpoint(body), allowed);
  assert.equal(validate(resume), resume);
  assert.throws(() => validate(resume.replace("failure-1", "other-branch")), /unknown source entry/);
  assert.throws(() => validate(resume.replace(/Next action:.*/, "Next action: TBD")), /usable next action/);
  assert.throws(() => validate("## Resume\nDeliverable:\nLast observed result:\nNext action:"), /usable deliverable/);
  assert.throws(() => validate(`Preamble\n${resume}`), /open with Resume/);
  assert.throws(() => validateResume(resume, allowed), /completion marker/);
});

test("complete work can omit its next action but cannot include a contradictory action", () => {
  const complete = `${opening}\nStatus: Complete\n\n### Evidence\nThe verification passed.`;
  assert.equal(validateResume(checkpoint(complete), allowed), complete);
  assert.throws(
    () => validateResume(checkpoint(`${opening}\nStatus: Complete\nNext action:\n  Verify the result.`), allowed),
    /complete checkpoint includes a next action/,
  );
});

test("a wrapped pending action is stored as one field with its citation", () => {
  const wrapped = `${opening}\nStatus: Pending\n- **Next action:**\n  - Retrieve the original diagnostic [entry failure-1].\n\n### Evidence\nThe fixture failed.`;
  const expected = `${opening}\nNext action: Retrieve the original diagnostic [entry failure-1].\n\n### Evidence\nThe fixture failed.`;
  assert.equal(validateResume(checkpoint(wrapped), allowed), expected);
  assert.throws(
    () => validateResume(checkpoint(`${opening}\nNext action:\n\n### Evidence\nThe fixture failed.`), allowed),
    /usable next action/,
  );
  assert.throws(
    () => validateResume(checkpoint(`${opening}\nNext action:\n\nThe fixture failed.`), allowed),
    /usable next action/,
  );
  assert.throws(
    () => validateResume(checkpoint(wrapped.replace("diagnostic [entry failure-1]", "diagnostic [entry other-branch]")), allowed),
    /unknown source entry other-branch/,
  );
});

test("repair changes only the unusable header field and preserves the original evidence", () => {
  const evidence = "\n\n### Evidence\nThe diagnostic returned exit 73 [entry failure-1].";
  const failed = checkpoint(`${opening}\nNext action: None${evidence}`);
  const repair = resumeRepair(failed, new Error("checkpoint has no usable next action"), "Verification completed.");
  assert.match(repair.instruction, /Verification completed/);
  assert.match(repair.instruction, /Return one line/);
  assert.equal(repair.apply("Status: Complete"), checkpoint(`${opening}\nStatus: Complete${evidence}`));
  assert.equal(
    repair.apply("Next action: Verify the result."),
    checkpoint(`${opening}\nNext action: Verify the result.${evidence}`),
  );
  assert.throws(() => repair.apply("Status: Complete\n### Replacement"), /invalid checkpoint header repair/);
  assert.throws(() => repair.apply("Next action: TBD"), /invalid checkpoint header repair/);
  assert.throws(
    () => validateResume(repair.apply("Next action: Read [entry other-branch]."), allowed),
    /unknown source entry other-branch/,
  );
  assert.equal(resumeRepair(failed, new Error("checkpoint completion marker missing or duplicated")), undefined);
});

test("a repair cannot mark explicit pending work complete", () => {
  const pending = checkpoint(`${opening}\nStatus: Pending\nNext action: None`);
  const repair = resumeRepair(pending, new Error("checkpoint has no usable next action"));
  assert.throws(() => repair.apply("Status: Complete"), /invalid checkpoint header repair/);
  assert.equal(validateResume(repair.apply("Next action: Verify the fixture."), allowed), `${opening}\nNext action: Verify the fixture.`);
  assert.throws(() => validateResume(checkpoint(`${opening}\nStatus: Unknown`), allowed), /invalid checkpoint status/);
});

test("invalid citations or model protocol in a draft cannot trigger a header repair", () => {
  for (const [body, failure] of [
    ["Obtain [entry other-branch].", /unknown source entry other-branch/],
    ["<think>Internal model output</think>", /reasoning\/tool protocol/],
  ]) {
    const failed = checkpoint(`${opening}\nNext action: None\n\n${body}`);
    assert.throws(() => validateResume(failed, allowed), (error) => {
      assert.match(error.message, failure);
      assert.equal(resumeRepair(failed, error), undefined);
      return true;
    });
  }
});

test("repair inserts an omitted field without removing lines or concealing a displaced action", () => {
  const evidence = "### Evidence\nA known observation [entry failure-1].";
  const error = new Error("checkpoint has no usable next action");
  const missing = checkpoint(`${opening}\n\n${evidence}`);
  const repair = resumeRepair(missing, error);
  assert.equal(repair.apply("Next action: Verify the result."), checkpoint(`${opening}\nNext action: Verify the result.\n\n${evidence}`));
  const displaced = checkpoint(`${opening}\nAn extra line.\nNext action: Verify the result.\n\n${evidence}`);
  assert.equal(resumeRepair(displaced, error), undefined);
});

test("a bounded repair request still retains the full draft when applying its reply", () => {
  const remainingBody = `\n\n### Evidence\n${"Recorded observation. ".repeat(350)}Retained tail.`;
  const failed = checkpoint(`${opening}\nNext action: TBD${remainingBody}`);
  const repair = resumeRepair(failed, new Error("checkpoint has no usable next action"));
  assert.doesNotMatch(repair.instruction, /Retained tail/);
  assert.equal(repair.apply("Next action: Verify the result."), checkpoint(`${opening}\nNext action: Verify the result.${remainingBody}`));
});

test("Qwen4 accepts terminal marker formatting and repeated terminal markers", () => {
  const { validate } = stockResumeValidation(allowed);
  for (const suffix of [
    `**${CHECKPOINT_MARKER}**`,
    `- \`${CHECKPOINT_MARKER}\``,
    `**${CHECKPOINT_MARKER}**\n\n- ${CHECKPOINT_MARKER}\n${CHECKPOINT_MARKER}`,
  ]) assert.equal(validate(`${resume}\n${suffix}`), resume);

  for (const suffix of [
    `**${CHECKPOINT_MARKER}**\nAnother paragraph.\n${CHECKPOINT_MARKER}`,
    `\`\`\`text\n${CHECKPOINT_MARKER}`,
    `${CHECKPOINT_MARKER}\nAnother paragraph.`,
  ]) assert.throws(() => validate(`${resume}\n${suffix}`), /completion marker/);
  assert.throws(() => validateResume(`${resume}\n**${CHECKPOINT_MARKER}**`, allowed), /completion marker/);
});

test("Qwen4 requires explicit confirmation to recover a missing marker", () => {
  const { validate, repair } = stockResumeValidation(allowed);
  const draft = `${resume}\n\n### Evidence\nObserved exit code 73 [entry failure-1].`;
  const error = new Error("checkpoint completion marker missing or duplicated");
  assert.throws(() => validate(draft), /completion marker/);
  const confirmation = repair(draft, error, "Verify the diagnostic before retrying.");
  assert.match(confirmation.instruction, /Observed exit code 73/);
  assert.match(confirmation.instruction, /Verify the diagnostic before retrying/);
  assert.equal(validate(confirmation.apply(CHECKPOINT_MARKER)), draft);
  assert.throws(() => confirmation.apply("INCOMPLETE"), /could not be confirmed/);
  assert.throws(() => confirmation.apply(`${CHECKPOINT_MARKER}\nextra`), /could not be confirmed/);

  assert.equal(repair(`${draft}\n\`\`\`text\nUnclosed excerpt`, error), undefined);
  assert.equal(repair(`${draft}\n**${CHECKPOINT_MARKER}**\nMore text.`, error), undefined);
  assert.equal(repair(`${draft}\n[entry wrong-branch]`, error), undefined);
  assert.equal(repair(`${draft}\n${"x".repeat(12001)}`, error), undefined);
});

test("the compactor gets the actual retained boundary and a mode with structured records by default", () => {
  assert.match(resumeInstruction({ firstKeptEntryId: "recent-1" }), /starting at entry "recent-1"/);
  assert.match(resumeInstruction({ emptyTail: true }), /keep no raw recent turns/);
  assert.equal(compactionVariant(""), "structured");
  assert.equal(compactionVariant("prompt"), "prompt");
  assert.throws(() => compactionVariant("typo"), /PI_COMPACTION_VARIANT/);
});
