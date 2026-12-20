# Compaction memory and continuation

`/compact` shortens the active context of the selected branch. The saved
JSONL transcript keeps the original messages. A subsequent request uses the
checkpoint and retained recent messages, with the current system prompt,
tools and context exclusions. Use `/history` to read the original turns.

## What Pi sends

1. Pi projects the active branch through the same message, reasoning and
   tool-pair filters used for generation. It separates the older material
   to summarise from the recent context to retain. Earlier summaries can
   stand in for older messages.
2. The default `structured` variant supplies Resume instructions, the
   requested focus from `/compact` and bounded evidence. The evidence links
   requirements, corrections, permissions, tool outcomes and unresolved
   work to the session entries that support them. A recorded tool outcome
   proves only what the tool reported.
3. Pi chooses a request path from the registered engine capabilities. It
   can reuse the full conversation prefix to avoid processing the older
   history again. It disables tool execution for the summary.
4. Pi saves the checkpoint and the boundary of the retained history. On
   the next turn it restores applicable records and the current task plan.
   The retained messages stay available as messages, so the summary need
   not repeat them verbatim.

The Resume outline guides the model. Free-form text is acceptable. A
particular heading, next action or completion marker is optional. Unknown
source citations are removed. Summaries can omit important details. Use
`pi_session_search` when installed to retrieve original entries by ID, or
inspect the transcript directly. An existing checkpoint can contain a fact
from a message excluded later.

## Checkpoint prompt reuse

| Profile | How Pi checks reuse | How Pi requests the summary |
| --- | --- | --- |
| Native Qwen4 | Exact prompt count and prefix preview for this chat | Continue the projected conversation with the checkpoint instruction |
| Stream-based chat with prompt progress, including Muse Glimmer | Exact count and the first reported cache sample at prefill | Continue while the measured prefix is reusable |
| Direct Qwen3.8 snapshot profile | Authenticated history and token prefix, with the worker's own preparation protocol | Generate a continuation from the prepared token IDs and verify the receipt |
| Managed SDK path without suitable reuse evidence | No speculative assumption about cache coverage | Summarise the older messages separately with the checkpoint instructions |

The [SDK integration](../../../integrations/pi/qwen-stock-compaction.mjs)
uses the internal name `stock` for the SDK lifecycle. With a managed profile
it supplies the fork's checkpoint instructions and evidence. The
[registry](../../../integrations/pi/pi-backends.mjs) chooses the adapter.
A portable profile can use a different transport from the same model's
direct desktop deployment.

The SDK continuation needs the same model and provider as the previous
assistant response, a matching endpoint, the projected system prompt and an
exact count. Pi preserves the tool definitions and sets `tool_choice` to
`none`. At least half the prompt must match and at least 2,048 output tokens
must fit. With stream-based measurement, a short match can stop the first
request during prefill. Once output starts, a late sample cannot cancel it.
A disk snapshot is unnecessary for reuse of a resident GPU prefix.

If the continuation cannot be used, Pi can send a separate request for the
older history. **Summary request 2** counts attempts within the same
compaction. It does not count saved checkpoints. Input includes cached
tokens. Uncached tokens indicate fresh prefill. Even a warm summary request
can be followed by a cold first turn because the checkpoint changes the
conversation prefix.

## Direct Qwen3.8 snapshots

The [snapshot adapter](../../../integrations/pi/qwen-radiance-compaction.mjs)
uses the normal renderer and generated token history. This avoids changing
token boundaries by decoding and re-encoding an earlier answer. The
[route table](../../../integrations/pi/qwen-api.mjs) maps preparation to
`/v1/chat/prepare-compaction` on aimgr or `/qwen/prepare-compaction` on the
direct worker. The remaining context bounds the output.

The preparation and recovery data link the selected session, branch and
token prefix. A successful snapshot transition flushes pending state and
commits the new generation before retiring older cache data. The historical
token count excludes the new checkpoint instruction. A receipt for a
different branch or changed input cannot stand in for current evidence.

The direct path can also capture bounded workspace observations and file
references. Repository state describes the working tree at capture time.
Execution handles are historical observations and need rechecking. The
[workspace capture](../../../integrations/pi/qwen-compaction-workspace.mjs)
and [file capture](../../../integrations/pi/qwen-compaction-files.mjs)
limit reads. A file reference or omission does not imply that the full file
is in the model's next request.

## Interruption, recovery and fit

- **Esc** cancels the transaction. A change of branch also protects against
  saving a result on the wrong branch.
- **Alt+C** becomes available when there is usable summary text. It finishes
  the current attempt early and marks the checkpoint incomplete. Pi checks
  the active session, branch and model before acting.
- **Compacted locally** means Pi used a bounded local recovery checkpoint
  when the model or its output was unavailable. Review original evidence
  before relying on a partial checkpoint. Repeating `/compact` with no older
  history to summarise can finish without a new entry.
- **Context fit** includes the system prompt, tools, checkpoint, retained
  history and pending text. Pi can shorten the summary, move a boundary or
  replace a large retained tool result with a reference. If a queued request
  still cannot fit, Pi can save the checkpoint and hold that request.

The [SDK compactor](../../../packages/coding-agent/src/core/compaction/compaction.ts)
and [successor check](../../../packages/coding-agent/src/core/compaction/successor.ts)
implement these safeguards. Use [tool-result recovery](../../../docs/TOOL_REHYDRATION.md)
for archived output and [planning mode](../../../docs/PLAN_MODE.md) for the
independently saved task plan.

## Automatic compaction during generation

The [session guard](../../../packages/coding-agent/src/core/agent-session.ts)
for the registered Qwen3.8 snapshot model can interrupt a long response
when fresh usage reaches `min(window - reserve, max(240000, window - 13792))`.
Here `reserve` is `compaction.reserveTokens`. For example, a 327,952-token
window and a 16,384-token reserve give a threshold of 311,568 tokens.
The ordinary between-request checks also apply. Disabling automatic
compaction disables the stream guard.

Pi saves the interrupted answer before compacting. Unfinished tool calls
remain archival data and are never executed as complete calls. A successful
checkpoint can continue the validated interrupted turn without adding a
user message. Cancellation stops automatic continuation.

## Verify a change

From the repository root, follow the [build instructions](../../../README.md#develop-and-package)
and run the installed SDK suite and desktop/relay compatibility checks.
The fixtures cover prompt projection, short matches, cancellation, partial
saves, local recovery and repeated compaction. They use disposable sessions.
Use [continuation replay](../../../docs/COMPACTION_REPLAY.md) to compare
the default structured variant against the prompt-only and baseline controls.
Hardware cache hit rates and semantic quality require separate measurements.
