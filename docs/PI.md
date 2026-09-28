# Pi and persistent sessions

## Read the footer

The footer is one continuous line that wraps to the available width. Its order is
workspace/branch → context → cache → GPU temperatures/fan → Pi usage totals →
model/thinking level. Context usage and capacity use full comma-separated numbers,
followed by the percentage; there is no zero-padding or abbreviated context limit.

| Cache counter | Meaning |
| --- | --- |
| `GPU` | Estimated tokens currently reusable from this chat's GPU cache. |
| `RAM` | Additional cached tokens available from system RAM. |
| `Disk` | Tokens covered by the current verified disk snapshot. This is durable backup coverage and may overlap GPU/RAM, rather than only the tokens that must be read from disk next. |
| `Cold` | Estimated tokens not covered by reusable GPU/RAM/disk state that need model computation. |

Consequently, **do not add all four counters together**. A memory-only tail can
make GPU coverage exceed Disk coverage. Compaction changes the generation being
reported; saved coverage for the previous generation is not credited to the new
checkpoint. Unknown or stale measurements appear as unavailable, not zero.

The two temperatures are **junction, then edge**, followed by fan percentage.
One file-locked temperature probe per host/state serves all windows once per
second. Scheduler/cache metadata refreshes every 0.5 seconds without copying GPU
buffers. Pi's existing input/output/cache-usage totals follow the temperatures.

## Read the working spinner

The spinner follows the request's actual backend phase when telemetry is present:
preparing/submitting → admission or GPU queue → handover/cache lookup/restore →
uncached prompt prefill → reasoning, answer or tool-argument generation → tool
execution. Phases that are unnecessary can be skipped.

Queue messages identify the blocking chat and what it is doing. Allocation of
handover RAM, loading cached context, finishing a cache update and computing
uncached tokens have separate labels and timers. Waiting for admission does not
mean a cached prompt is empty; reuse is reported once observed. If telemetry is
missing, the display says the wait is unknown rather than guessing.

Prefill progress is published after each completed GPU chunk, using the same
phase feed for ordinary turns and compaction. A chunk that has only been
scheduled is not counted as processed. Pi reads the feed every 100 ms; the count
stays still while a chunk runs, then advances by the completed amount. Bulk cache
and scheduler snapshots retain their half-second cadence. None of these updates
adds GPU synchronization or interpolates an estimated processed-token count.

During generation, `x t/s, y t/s avg` means a three-second rolling rate followed
by the average after first data. The rate clock excludes observed waits for
another chat, while elapsed time continues to show the full wait. `first data`
is the time from starting the provider request to its first observed output,
including any admission, restoration or prefill before that output.

Usage updates continue while tool arguments are buffered. The spinner distinguishes
`generating edit arguments` from `applying edit`, and times the tool execution.
Reasoning counts appear only when a positive count is known. Backend wait/tool
states replace the generation-rate display when the model is no longer emitting
output.

## Purge earlier thinking, retain future thinking

This is useful when runaway thinking has poisoned a chat with repetitive
reasoning that later turns keep echoing. Purging those earlier thinking blocks
removes that loop-reinforcing history from future model inputs while retaining
new thinking.

Run `/purge-thinking` while the chat is idle to exclude its current thinking
blocks from subsequent prompts. New thinking is retained from that point on,
including across later user messages. The command overrides
`preserve_thinking=false` for this chat branch without changing the global model
configuration or whether the model generates fresh thinking. Use
`/purge-thinking status` to inspect the saved policy; running the purge again
excludes thinking accumulated since the previous purge.

The cutoff is saved as session entry IDs, so it survives restart, resume and
compaction. Normal requests and checkpoint generation apply the same filter.
Prose, tool calls, tool results and user messages remain in context. Original
thinking remains in the saved transcript; existing compaction summaries are not
rewritten. Navigating to a branch before the purge restores that branch's policy.
The next request may need to prefill the suffix after the first removed thinking
block. Later requests can reuse the new prefix normally. No backend restart is
required.

## Compaction transaction

Manual `/compact` and automatic compaction use the same checked transaction:

1. Prepare the checkpoint prompt and verify that the historical token prefix is
   unchanged, allowing cached context to be reused.
2. Calculate the available context capacity for checkpoint output. There is no
   separate fixed summary-token cap; the model's remaining context is the limit.
3. Submit the request and time admission, GPU queue ownership, handover, cache
   lookup/restore, prefill and checkpoint generation separately when observed.
4. Validate required sections, the completion marker and finish status, then
   save the checkpoint and flush the pending KV tail.
5. Commit the conversation's new generation before retiring old snapshots.

A failed validation retains the original transcript. Cleanup failures are shown
and retirement is retried on a subsequent request. Compaction is a model-generated
summary; transactional safety does not make that summary semantically lossless.

The progress widget updates in place, with checkpoint-token counts, a three-second
generation rate and per-phase timers. It disappears when finished; the durable
`Compacted from … tokens` entry records total time. Text already typed in the
editor is preserved across completion of compaction.

## Tool-output archives and backend errors

Oversized tool outputs get bounded context views after the full result is saved
to an authenticated archive. `qwen_rehydrate_tool_turn` retrieves exact line ranges
or literal matches, preserving access to evidence without resending every large
tool output on every request.

Recorded EngineCore errors are attached as expandable diagnostics: `Ctrl+O`
reveals the traceback, and `/backend-error` retrieves the latest recorded failure.
A missing traceback is reported explicitly; a forced kill may leave none.

Start `tools/coherence serve` on the GPU host if its API is unavailable. Retain
failing artifacts when verification fails; prepare into a fresh `--state` rather
than bypassing checks.

A new Coherence installation uses its own snapshot namespace. It does not
automatically import another backend's KV files. State/arithmetic compatibility
must be established before such a migration can reuse model state.
