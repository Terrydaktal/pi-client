# Pi and persistent sessions

The [Pi client](../../../README.md#what-this-fork-adds) supplies the patched SDK,
extensions and launcher. [aimgr](https://github.com/Terrydaktal/aimgr) manages
GPU allocation, engine deployments and inference on the AI host. The
[command guide](../../../docs/PI.md) covers both desktop and portable sessions.

## Start or resume a workspace

Run `pi` in the workspace whose history you want to use. Interactive Fish
reattaches to an existing project tmux session before starting another Pi.
Launch arguments apply when starting a process. On a new launch, `pi` uses
the installed desktop build and resumes the newest project chat with
`xhigh` thinking. If the workspace has no history, it starts a chat.

```sh
pi
pi --new
pi --thinking low
pi --session SESSION_ID
pi --fork-version
```

The desktop shortcut expands to
`pi-remote-qwen-radiance --no-install --thinking xhigh --session last`.
The long command remains available for explicit launcher invocations.
Use `pi --` followed by SDK arguments for direct option forwarding.
The previous standalone installation on this desktop is available as
`pi-stock`. Use `pi-opsec` for the isolated environment.

Pi restores the selected branch's saved model. A different worker can remain
resident. Opening history, choosing a model and sending a message never
request a GPU handover. Only use `/load` when you want the selected model
loaded. If a send was blocked, submit the draft again after loading.

The launcher keeps model-neutral transcripts in `WORKSPACE/.pi/sessions`.
Exclude `.pi/` from version control. Reusing the transcript with another
model can require a fresh prefill. The [manifest](../../../integrations/pi/client-manifest.json)
pins the SDK. The startup banner and `pi --fork-version` identify the fork
build while `pi --version` reports its upstream package version.

The launcher disables automatic context-file discovery. Configure the
absolute `operatingPrompt` path in `~/.config/qwen-r9700/pi-radiance/client.json`
to replace the [bundled desktop prompt](../../../integrations/pi/prompts/qwen-radiance-desktop-operating-prompt.md)
for all models. Use `--dry-run` to inspect the selection. A configured file
must be readable and nonempty. Normal launches and `/restart` refresh the
desktop extension profile and prompt even with `--no-install`. The installed
SDK remains a separate build. Pinned launches use their recorded inputs.

Pi Opsec uses the portable inventory. Its external launcher selects the guest
prompt, extra tools and restricted connection. In a managed guest terminal,
`/restart` checks for a verified guest release. See [local configuration](../../../docs/PI.md#local-configuration).

`--reuse-existing` is an alias for `--no-backend-start`. Pi can open a saved
chat while SSH authentication, forwarding and worker checks run in the
background. History, context inspection and local commands remain available
offline. An unreachable manager leaves the worker state unknown. A confirmed
unloaded worker can coexist with a healthy tunnel and manager. Generation
and live token counts require a reachable model.
RPC starts before backend readiness, so local control and history remain accessible.
A single headless `/tools`, `/context status`, `/plan show` or `/qwen-timing`
command opens directly without a backend probe. Print mode emits its text and JSON
mode emits a `notification` event. RPC `abort` waits for an active manual
compaction to stop and returns any unsubmitted steering and follow-up drafts in
`data.queued`.
Temporary heartbeat and API-probe failures are retried for at most six seconds,
with cancellation preserved. Unsafe metadata, lost connection ownership,
authentication/model mismatches and a confirmed stopped backend still block
submission. Errors identify the failed readiness check instead of calling every
failure an offline backend. These checks send only metadata GET requests.
The status writer publishes by atomic replacement. Readers reopen a retired
file if replacement occurs between opening and validating it, while still
rejecting hardlinks, unsafe permissions and mismatched process identities.
Heartbeat freshness is checked after asynchronous reads complete, so slow local
file I/O cannot turn a newly published receipt into a false future timestamp.

Desktop Pi normally connects to aimgr through an SSH local forward.
The local SSH client listens on `127.0.0.1:18000`, connects to the host's
SSH server and forwards requests to `127.0.0.1:18000` on the AI host.
The two loopback addresses belong to different machines. The Python
supervisor manages Pi and its connection. The direct Qwen3.8 path can
also use a dedicated forward. `/backend` reports the route it can confirm.
The guest uses its local relay and needs no SSH login to the GPU host.

## Recognize an older running Pi

The title marks Pi's application label when loaded code differs from the
selected installation. A low line marks extension or launch-profile changes.
A strike marks an SDK change. The patched Breeze theme shows these as yellow
and red respectively. The check uses local installation data, independently
of the GPU worker or the latest upstream release.

Titles show the session's full working directory with the home directory
shortened to `~`, for example `π - ~/tasks/emma`, rather than only `emma`.
An optional session name remains before the directory; paths outside home stay
absolute. The terminal may append its own ` - Terminal` suffix.

Checks run asynchronously after filesystem changes, with a one-second debounce
and a thirty-second fallback. Unchanged files reuse content hashes; no check runs
per token or decode round. The baseline survives `/reload` and session switches,
and restoring the matching installation clears the strike. Missing or incomplete
replacement files leave the last established state unchanged. Identity coverage
includes compiled Pi SDK JavaScript and explicitly loaded extension files and
their literal local imports; it does not claim to track every third-party or
dynamically computed import.

Use `/restart` while idle to load the selected release. Reattaching to an
existing tmux pane keeps the running client. `/reload` cannot replace the SDK.

### Application build identity

Run `launchers/radiance/scripts/install-pi-coding-agent` from the repository
root to install the SDK and desktop profile. The default install directory is
`~/.local/share/qwen-r9700/pi`. For a staged installation, look under
`<runtimeRoot>/install`. The launcher uses the versioned SDK directory and
the content-addressed desktop release selected by `desktop/current`.
The release's `profile.json` records its files and hashes.

For a [managed desktop release](../../../docs/PI.md#desktop-release-retention),
run `launchers/radiance/scripts/install-pi-desktop` from the repository root.
It stages the SDK and profile together, names the release from the verified
fork version and updates its internal `bin/pi` link. Set `runtimeRoot` in the
desktop configuration to the printed release directory. The next launch
or `/restart` updates `current` and `previous` under `~/.local/share/pi-client/`.
Keep the public `pi` command linked to the desktop launcher.

The SDK's `coherence-build.json` sits beside the installed
`@earendil-works/pi-coding-agent/package.json`. It records the compiled
JavaScript inventory and verified source inputs. See [build and verification](../../../README.md#develop-and-package)
for a disposable build and [manifest checks](../../../docs/PI.md#maintain-the-client)
for a runtime that already exists.

Interactive Pi clients with the build monitor write a private, atomic startup
record at `$XDG_RUNTIME_DIR/pi/processes/<PID>-<startticks>.json`. It preserves
the initial application entry point, package version, SDK fingerprint and selected
extension fingerprint across session switches and reloads. A separate `latest`
section is checked after filesystem changes and every thirty seconds. Declared
extensions, literal local imports and the selected launcher's source are covered;
ordinary auto-loaded user extensions are included when discovery is enabled.
This is a finite source inventory, not a claim to identify every dynamically
computed import or third-party dependency. No conversations or model tensors
enter either record.

ApplicationLauncher compares this evidence independently of Node's ELF build
identity. It distinguishes **Current**, **Restart required**, **Installation
needs updating**, and **Unknown**. Missing, malformed, unsafe or more than
ninety-second-old evidence cannot establish that Pi is current. Visible expanded
Pi details refresh every two seconds; closing the popup stops these reads.
An older Pi process without the recorder needs a normal quit/relaunch: its loaded
build identity cannot be reconstructed from today's installed files.

The runtime record is removed on normal shutdown. Lack of a private, owned
`XDG_RUNTIME_DIR` disables publication while preserving normal Pi behavior.
Pi Opsec packages and verifies the same installed manifest inside its guest;
the guest process record belongs to that guest's runtime directory.

## Quit or restart Pi

A compatible tmux server identifies the viewer submitting `/quit` or `/exit`.
Only that viewer detaches. The Pi process, other viewers and any active work
continue. Outside that integration the commands cancel active work and close
Pi normally. Neither operation stops the shared backend.

`/restart` starts the latest installed Pi client in the same terminal and
reopens the current chat. Use it when Pi is idle. The shared backend keeps
running. To carry text into the reopened editor, use `/restart <draft>`.

## Inspect loaded tools

`/tools` lists the tools registered in the current Pi session, with their
descriptions and enabled or disabled status. It reads the live registry each time,
including tools from loaded extensions, so the list reflects the current session
rather than a configured default. This command runs locally, sends no model
request and does not change which tools are enabled. Normal Pi and Pi Opsec use
the same command through the shared Pi extension.

Radiance loads `pi-session-search`, `pi-web-tools` and `pi-archive-search` when
present under `~/Dev` or `PI_TOOLS_ROOT`. The archive tool searches existing
Telegram, diary, Aibackman, and Backman indexes using the local Pi client's private
`~/.config/pi-search-tools/archive-sources.json` (or
`PI_ARCHIVE_SOURCES_FILE`). It does not replace `pi_session_search` for Pi
history. Restart the Pi client to load the tool and check it with `/tools`;
the backend does not need restarting.

`/action-receipts` shows the recent file and command attempts Pi recorded in this
session. A tool can return before its batch finishes and before its result enters
the model transcript. Pi records that outcome as soon as it observes the return.
An attempt with no observed result appears as unknown when the session reopens.

## Read timing and token receipts

`Message` reports the prefill attributed to that user message. A `Tool Result`
reports its execution time and any prefill attributed to that result when the
model continues. `Tool Batch` reports shared and per-result prefill once across
the batch. Tool time in the turn summary counts overlapping calls once.

`Total`, `Stopped` and `Failed` retain timing receipts in the transcript.
Attributed prefill tokens cover the new user message and tool results.
Prefill time includes work to recompute older history. Cached reads are
excluded from new prefill. Estimated values carry `~`. The timestamp is UTC.
Use `/qwen-timing` for request and tool phases.

## Browse large reopened transcripts

In regular terminal mode, `PI_TRANSCRIPT_HISTORY_LIMITED=1` limits initial rendering. When
Pi shows **Earlier transcript**, use `/history` to browse the active branch in
pages. Use the arrow keys or Page Up and Page Down to scroll, Home and End to
jump, Ctrl+O to expand tool output, and Escape to return to the editor. The
history view renders the saved tool calls, results and receipts for the current
page, including turns before a compaction checkpoint. Editor history and the
model's context still use their normal session projections.

## Control the backend from Pi

Use `/backend` or `/backend status` to inspect the connection without
submitting a model request. The first lines distinguish aimgr reachability,
engine software, deployment revision and the selected model's state.
A GPU owner can differ from the selected model. Manager telemetry can
also supply hardware, uptime, startup duration, requests and worker KV usage.
These are worker totals. The footer reports the active chat's cache.

The [identity resolver](../../../integrations/pi/aimgr-status.mjs) prefers
live metadata. It can use the installed catalogue when a relay supplies
only a serving model. A conflicting build suppresses the catalogue revision.
A stale or missing sample cannot establish a GPU owner.

| Command | Desktop Radiance | Generic chat or restricted relay |
| --- | --- | --- |
| `/model` | Save the chat selection | Same |
| `/load` | Request the selected worker and check readiness | Use the manager load route or restricted relay selector |
| `/backend start` | Start the selected worker where supported, subject to admission | Use `/load` |
| `/backend stop` | Graceful stop where supported, including snapshot flush on direct Qwen3.8 | Unavailable |

A handover or stop can affect other chats. If Pi reports a pending
operation or loses its connection, check `/backend status` before retrying.
A model restart clears warm GPU and host state. Restarting Pi alone leaves
the worker running.

## Read the footer

The wrapping footer shows workspace and branch, context usage and limit,
auto-compaction count, cumulative input and output usage, cache coverage,
GPU readings, model, thinking level and active status messages. The usage
abbreviations are `c` for cached input, `u` for uncached input including cache
writes and `o` for output.

After compaction, the previous prompt's usage is invalidated. The context counter
shows `?` only until fresh provider prompt usage arrives, then includes the current
stream's output as it grows, before the answer is saved. Cache-read/write tokens
are included once; reasoning is already part of output. Zero, output-only, failed
or mismatched-model partials cannot restore a stale pre-compaction count. This
uses the existing stream updates without a tokenizer request or backend work.

| Cache counter | Meaning |
| --- | --- |
| `VRAM` | Estimated tokens currently reusable from this chat's GPU cache. |
| `RAM` | Tokens covered by the host cache where the engine reports it. |
| `Disk` | Reusable snapshot coverage, which can overlap memory. This is independent of physical bytes occupied. |
| `Cold` | Tokens needing prefill according to the idle reuse check or estimated from live request telemetry. |

Consequently, **do not add all four counters together**. A memory-only tail can
make GPU coverage exceed Disk coverage. Compaction changes the generation being
reported; saved coverage for the previous generation is not credited to the new
checkpoint. Unknown or stale measurements appear as unavailable, not zero.

On profiles with an idle preview, Pi checks the context when the cache or context changes.
The check uses a short fixed suffix. A complete miss shows `Disk 0 · Cold` with
a red token count. A partial cold count over 10,000 uses yellow. While the
result is pending, Pi shows `Cold …` and highlights the saved disk count in
yellow when available. The backend first checks the typed prompt on submission.

The preview uses CPU tokenization and the same prefix matcher as admission.
It reads cache metadata without loading cache blocks and runs independently of
Enter. It requires the cache-preview runtime and the patched Pi SDK. Older
telemetry still supplies physical residency and disk backup counts.

When you open a saved chat, Pi can ask a resident native Radiance worker to
prefetch its snapshot. The hint contains the model and Pi session ID. The worker
uses spare host cache space while idle and matches the actual prompt when you
send a message. Pi also warms the selected tools' grammar on a freshly loaded
worker so the first request can reuse the compiled grammar.

For stream-based profiles, Pi measures reuse during the request. A **last
measured** value describes the previous input at decode time. The next
prompt can differ. Muse Glimmer reports active GPU KV and has no durable
snapshots. Its cold count can fall to zero as prefill finishes. Switching
models clears the old readings and discards late replies.

Hardware samples show junction and edge temperatures, fan percentage and
used/total GiB for the whole GPU. The shared feed updates four times per
second and Pi skips unchanged publications. GPU load percentage is omitted
from the footer. Temperatures can remain visible while the selected model
is unloaded. A temperature reading cannot identify the current GPU owner.

## Read the working spinner

The spinner follows the backend phases reported for each request.
preparing/submitting → admission or GPU queue → handover/cache lookup/restore →
uncached prompt prefill → reasoning, answer or tool-argument generation → tool
execution. Phases that are unnecessary can be skipped.

Queue messages identify the blocking chat and what it is doing. Allocation of
handover RAM, loading cached context, finishing a cache update and computing
uncached tokens have separate labels and timers. Waiting for admission does not
mean a cached prompt is empty; reuse is reported once observed. If telemetry is
missing, the display says the wait is unknown rather than guessing.

Stream-based workers report prefill progress in the response. Native
Radiance workers can also report scheduler and cache phases separately.
Pi uses observed progress, so the count can stay still during a large chunk.
A worker that reports speculative decoding statistics can show the last
verification round in milliseconds and draft acceptance over three seconds.

A tool continuation ignores the previous response's phase and coarse scheduler
status. Until the backend reports the new request, the spinner says
`preparing next response · awaiting new backend request`, rather than inheriting
the old prompt's ready state. `/qwen-timing` shows the current or last response's
numeric preparation and first-output durations. Backend phase durations are
elapsed times, including the final prompt execution, not isolated GPU kernel times.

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

Completed reasoning, commentary, answers and tool cards show elapsed time.
Token counts appear when the backend supplies an exact count. For a tool call,
the count covers the sampled tokens inside its outer tool-call tags. `Tool Result`
first shows the tool's execution time. When the continuation reports how many
uncached tokens it processed for the result, Pi adds that count to the same
line. The time after `prefilled in` measures the backend's prefill. A
`(prompt)` suffix means that time includes other uncached prompt tokens.
An image earlier in the conversation must still allow measurement of a later
text result. Reopening the chat restores the count and timing saved for that
result, including a measured zero.

A batch of tool results has one shared `Tool Batch` line. One blank row in
the terminal background sits above and below that line, including when it wraps.
The model-change notice uses the same spacing.

`Total` and `Stopped` show elapsed time for the whole turn. Both lines end with
the UTC date and time of completion or Escape in `YYYY-MM-DD HH:mm:ss` format,
for example `2026-12-07 01:36:11`.
When reopening older turns, Pi uses the time it saved the final entry if the
receipt has no completion timestamp. The breakdown shows time spent generating
model output (including tool arguments), prefilling requests and executing
tools. Overlapping tool executions count once. The `overhead` subtotal follows
tools and combines submission, client setup, server setup, admission, request
overhead, final response delivery, and unattributed elapsed time. Request
overhead is the remaining time from dispatch to
first output after the measured backend phases. It can include transport in
either direction, server work the backend did not time, and delivery of the
first token. A tilde on `overhead` means it includes an estimated timing.
Cache restore, preemption and compaction have their own timings when present.
Both summaries put the breakdown in parentheses after elapsed time, followed
by the token counts.

`/qwen-timing` shows the client timeline across requests and tools, including
cleanup after Escape. `Stopped` ends at the Escape timestamp. The timing view
also shows per-request server details. Disk read and verification timings
sit inside cache restore and can overlap. The native worker reports GPU image
encoding time and encoder cache hits. Windows tool timings cover remote
directory setup, upload, execution and cleanup when those stages ran.
The timing recorder keeps these details
in its bounded local JSONL trace. A tilde marks an estimate. If only some requests
supplied timings, Pi shows the measured subtotal with `≥` or labels an estimated
subtotal `(partial)`. Saved turns retain their recorded phases when reopened.
The `Message` receipt separates user prefill from tool-result prefill.
A provider may report the time for an entire prompt even when the token
count is specific to one block. The `(prompt)` suffix identifies this case.

The [transcript layout](../../../packages/coding-agent/src/modes/interactive/transcript-layout.ts)
keeps one plain row around standalone notices and after turn totals.
Adjacent coloured cards retain their own padding. Hidden blocks take no
space. The same policy applies to streaming and replay.

Tool calls can show provisional arguments while the engine is parsing
them. Pi saves structured calls and results. The engine's chat template
controls their representation on subsequent requests. Ctrl+O expands results.

## Choose what stays in context

Run `/context` while the chat is idle to choose individual user or assistant
messages, whole turns, or a range of older messages. Excluded content stays in
the transcript with its original text colours, strikethrough, and a red
background. The picker can restore excluded content and clear the styling.
Existing block exclusions from older versions still apply independently.
The picker shows reasoning, answers, tool calls and tool outputs separately.
Rows with the same message number share a selection.

| Key | Action |
| --- | --- |
| Up/Down, Home/End, Page Up/Down | Move through blocks, oldest first |
| Space | Select or deselect the highlighted message |
| `b` | Select all blocks of the highlighted type across the active context. Repeat to clear. |
| `t` | Select or deselect the highlighted message's whole turn |
| `r`, move, `r` | Select a range |
| `o` | Select everything from the oldest message through the cursor |
| `a`, `c` | Select all / clear the selection |
| `e`, `s` | Exclude from context / restore to context |
| `h`, `H` | Exclude / restore selected assistant thinking only |
| `u` | Undo the last pending change |
| `p` | Count the exact rendered prompt through the CPU tokenizer |
| Enter, Escape | Save / cancel all pending changes |

With `b` on Reasoning, `e` and `s` affect only reasoning, including when a
message also contains an answer or a tool call. Other types use whole messages.
Actions use the highlighted message when none are selected. Selecting a tool call
or result for exclusion includes its entire assistant message and all of that
message's tool results. Restoring any member restores the group. Thinking-only
changes leave the calls, results and prose intact.

To exclude all current reasoning from any row, press `a`, then `h` and Enter.
Radiance retains future reasoning on this branch without changing global model
settings. Use `H` on a selection to restore reasoning, including exclusions
saved by older versions of Pi.

An interrupted call with missing recorded results must stay excluded until those
results exist; the picker does not synthesize tool results to make it fit.

The picker shows approximate message token counts, clearly excluding the system
prompt, tool schemas and template. Press `p` for exact before/after prompt counts,
including those components. Previewing performs tokenization without generation
or GPU prefill. An unavailable tokenizer leaves selections unchanged.

`/context undo` reverses the last saved picker change; repeat it to step back
through earlier changes. `/context status` reports the current branch's active
exclusions. Decisions are saved as entry IDs, survive reload/resume and apply to
both ordinary requests and checkpoint generation. Navigating to an earlier
branch uses that branch's decisions. Earlier history already represented by a
compaction checkpoint is not available as individual messages in this picker;
restoring an old decision cannot unpack an existing checkpoint.

The first request after a change may need to rebuild the changed cache prefix.
The input draft is not cleared. Invalid saved decisions or unsafe tool pairing
block the provider request rather than silently restore excluded history.

## Compaction transaction

Manual and automatic compaction share the structured checkpoint policy.
Pi preserves the system prompt and tool definitions when counting and
continuing the selected history. For native Qwen4 it previews the match.
For Glimmer it checks the first prefill sample. Less than half the prompt
cached or fewer than 2,048 output tokens available can trigger a separate
summary of older turns. Both paths use the same checkpoint instructions.
See [compaction memory and recovery](COMPACTION_MEMORY.md).

The direct Qwen3.8 snapshot backend follows these steps.

1. Prepare the checkpoint prompt and verify that the historical token prefix is
   unchanged, allowing cached context to be reused.
2. Calculate the available context capacity for checkpoint output. There is no
   separate fixed summary-token cap. The model's remaining context is the limit.
3. Submit the request and time admission, GPU queue ownership, handover, cache
   lookup/restore, prefill and checkpoint generation separately when observed.
4. Check the summary text and finish status, then
   save the checkpoint and flush the pending KV tail.
5. Commit the conversation's new generation before retiring old snapshots.

Pi can save a bounded local recovery checkpoint if model output is unusable.
Alt+C deliberately saves available summary text as incomplete. Esc cancels.
Use `/history` to inspect the original transcript after any compaction.

The progress widget updates in place, with checkpoint-token counts, a three-second
generation rate and per-phase timers. It disappears when finished; the durable
`Compacted from … tokens` entry records total time. Text already typed in the
editor is preserved across completion of compaction.

## Snapshot reuse and disk writes

On snapshot-capable workers, snapshots bind chat identity, compaction generation, token prefix and compatible
runtime identity. The backend reuses compatible GPU state, restores parked RAM
state or loads compressed disk state before computing the missing suffix. An
incompatible snapshot cannot substitute for fresh computation.

### Direct Qwen3.8 snapshot path

Tool continuations preserve the generated assistant prefix rather than rebuilding
it with different tool-call spacing. Reuse verifies the old messages, model,
tokenizer, template and configuration, then checks a private canonical-prefix
witness and the actual streamed assistant/tool fields. JSON serialization alone
may differ; argument values and string contents must remain unchanged. The
current full render must still extend that same canonical prefix, so a new
instruction that changes historical thinking or template controls cannot silently
reuse the previous prefix. Repeated tool turns retain the entire authenticated
generated prefix. Unsupported or ambiguous cases keep the normal rendering path.

When an answer replaces a reused GPU endpoint, the backend may retain that one
earlier complete endpoint until the next admission. If the latest tail no longer
matches, it can select the earlier boundary after validating the full prefix and
all cache groups. This preserves an actual GDN/convolution checkpoint rather than
attempting to rewind recurrent state. Retention uses existing pool pages, is
limited to one earlier boundary with at most the number of cache groups plus two
exclusive pages, and yields to allocation pressure. Numeric decisions record
`matching_earlier_endpoint` when that fallback succeeds. It is optional; a missing
or incompatible earlier checkpoint still requires normal prefix lookup.

Immutable full-attention blocks are written once and reused. The changing tail
stays in GPU/system RAM and normally flushes after roughly 8,192 new tokens, or
before RAM eviction, clean shutdown, successful compaction or an explicit flush.
The previous complete disk head stays valid until its replacement is verified.
A crash can require recomputing the unflushed tail; clean shutdown must be allowed
to finish flushing it.

Compaction supersedes the old generation rather than accumulating generations
indefinitely. Stale requests cannot reactivate retired generations, and the old
GPU bank is discarded without a redundant save to handover RAM.

### Inspect durable coverage

Use `aimgr chat cache` on the desktop for Qwen snapshot inventory and
`aimgr chat cache --help` for the controls supported by the installed manager.
Use `aimgr chat cache list` for a single report and `aimgr chat cache verify CHAT`
to inspect a specific match. The model and chat identify the store. Disk status describes the evidence for
reuse. Activity describes what the worker is doing. A stored snapshot can
occupy bytes even when it matches zero tokens of the next prompt.

**Disk bytes** measure stored data, **Exclusive** identifies storage unique
to a chat and **Traffic** counts cumulative writes. None is a token count.
Disk tokens describe compatible prefix coverage. Cold tokens depend on the
prompt and the available cache tiers. A missing count means the available
evidence cannot establish it. Compaction, context edits, tool changes and
model changes can all change compatibility.

## Concurrent chats and priority

Pi saves `/priority` per chat. Supported levels come from the scheduler
advertised for the selected model. A native worker may expose an answer
lease across requests and intervening tools. A queued worker can prioritise
future admissions without interrupting a running response.

| Level | Behaviour |
| --- | --- |
| `/priority 0` | Normal scheduling |
| `/priority 1` | Precedence over lower priorities at the next supported admission boundary |
| `/priority 2` | Preemption at a safe step when the engine explicitly supports it |

The aimgr request queue supports levels 0 and 1. Pi attaches the priority
and confirmed answer identity to eligible requests. Equal priorities retain
normal scheduling. Priority cannot load a different model.

## Tool-output archives and backend errors

Oversized tool outputs get bounded context views after the full result is saved
to an authenticated archive. `rehydrate_tool_result` retrieves exact line ranges
or literal matches, preserving access to evidence without resending every large
tool output on every request.

Where the profile supports diagnostics, Pi collects bounded evidence after
provider failures such as an incomplete stream or a connection error.
The collapsed error gives an explanation and recovery step when the evidence
supports one. `Ctrl+O` shows the matching Python traceback, safe SDK code frames,
container health/exit/OOM status, host boot identity and available disk space.
`/backend-error` repeats the lookup explicitly. Successful generation performs
no extra diagnostic lookup or listener probe.

For a connection failure, Pi checks the local TCP listener separately from the
AI host. A refused local endpoint with a healthy remote backend calls for
relaunching Pi to recreate its tunnel or relay. A host boot inside the failed
request's time window is reported as a restart; available kernel records can
identify a fatal CPU machine-check. A previous boot failure is not attributed to
a later request. If SSH or the VM diagnostic relay is unavailable, Pi says which
lookup failed and leaves the underlying cause unconfirmed. A machine-check
identifies the detected failure, not necessarily the hardware/software trigger.

Ordinary request tracebacks are collected without requiring an EngineCore fatal
banner. Disk-full and allocation failures get specific recovery guidance.
The checks run only after an error, share a two-second host result cache, and are
bounded in time and output. Reports are display-only session entries and never
enter the model's context. The lookup cannot recover a traceback that a hard
reset erased or prove a root cause from a socket error alone.

### Direct Qwen3.8 diagnostics

The Qwen3.8 termination recorder can append one content-free record per completed request to
`/dev/shm/qwen-radiance-fair-public-stops.jsonl` on the GPU host. It captures the
core status before cleanup, including EOS, a configured stop token, output/context
limit, abort, error, repetition, or an explicit unknown cause. Records contain
hashed request/chat/generation identities, the completion timestamp, token
counts, limits, sampling settings and final round/acceptance counts. They never
contain token IDs, stop strings, prompts, answers or tool arguments.

Run this on the GPU host to inspect recent terminations.

```sh
jq -s '.[-10:] | map({finished_at_ms, request_id, chat_id, cause,
  finish_reason, output_tokens, total_tokens, generation_rounds, sampling})' \
  /dev/shm/qwen-radiance-fair-public-stops.jsonl
```

The last termination per generation is also in the completion-only
`qwen-radiance-fair-public-stops-status.json` file, with at most 16 generations.
Its hashed request ID and `finished_at_ms` correlate with
the existing round log to establish whether a response ended before another chat
took the GPU. This explains the backend's stop decision; it does not establish
why the model chose EOS or whether an answer is semantically complete. `aborted`
is the core status and can include an upstream stop-string decision, not only a
client cancellation. API/detokenizer-only causes and a crash before request
cleanup are not inferred from a missing record.

The recorder does no per-token work, GPU readback, synchronization or filesystem
sync. It writes only at completion, using existing CPU metadata. The RAM-backed
log rotates at 1 MiB, retains one previous file and creates files with mode 0600;
it is not durable across reboot. Pending records are bounded to 64. If a capture
or write fails, inference continues and the stop-status file reports
`stop_capture_failures` or `stop_log_dropped`; failed writes do not trigger retry
work on subsequent generation rounds.

An incompatible retained GPU endpoint can no longer prevent a replacement prompt
from being admitted indefinitely at “Checking reusable context”. If allocation
fails after endpoint reuse was rejected, the scheduler releases that optional
checkpoint's pins and retries. Matching continuations, outstanding copies and
transfer-owned pages stay protected; disk snapshots are unchanged. The numeric
cache-pressure record identifies when an unused endpoint was released.

Connection failures also retain an expandable report in the session. It captures
the original transport error codes before the SDK replaces them with a generic
`Request timed out.`, plus the endpoint, attempt duration, response-header timing
and bounded cause chain. `Ctrl+O` shows those details automatically beneath the
failed response. The report is a custom session entry, excluded from model context;
it contains no request/response bodies, headers, URL credentials or free-form
exception text. Local JSON inference requests retry one failed TCP connection
before any HTTP request is sent. Header/stream timeouts, resets, HTTP errors and
consumed request bodies are not replayed; cancellation also stops the retry.
If both connections fail, the report retains both attempts. Restart Pi
after installing the provider patch; `/reload` alone does not reload that module.

Use `/backend status` to inspect the connection. For an unloaded managed
model, use `/load` and retry when ready. Snapshot reuse across deployments
depends on engine compatibility and a matching token prefix.

## Tool names

The model sees these descriptive names. `/tools` shows which are enabled.
File tools use the installed Pi implementations with additional search options.
The shell tool uses Pi's configured shell, command prefix, session environment
and scoped `grep` and `find` adapters.

| Previous name | Current name |
| --- | --- |
| `read` | `read_file` |
| `bash` | `run_shell_command` |
| `edit` | `edit_file` |
| `write` | `write_file` |
| `grep` | `search_file_contents` |
| `find` | `find_files` |
| `ls` | `list_directory` |
| `search` | `google_ai_search` |
| `fetch` | `fetch_webpage` |
| `extract` | `extract_webpage_snippets` |
| `qwen_rehydrate_tool_turn` | `rehydrate_tool_result` |
| `session_search` | `pi_session_search` |
| `qwen_plan` | `manage_task_plan` |

Previous names are retained only in the internal history mapping; they are not
registered as tools. On startup, legacy active selections are translated to
their current names without enabling inactive native tools. Historical tool
identity metadata is translated only in outgoing model context, after context
filtering; stored transcripts and archived
bytes are unchanged. Plan permissions, compaction file restoration, shell-task
reminders and archive recursion guards recognize both naming generations.
Historical uses of `read_archived_tool_result` also map to
`rehydrate_tool_result`; new calls use the current name.

### Linux shell commands

On Linux, `run_shell_command` defaults to **120 seconds total** and **60 seconds
without output**. A byte on either stdout or stderr restarts the idle timer.
Set `timeout` and `idle_timeout` independently in seconds. Zero disables that
timer. The optional `cwd` accepts an absolute directory or a path relative to
the chat directory. This example allows a quiet build five minutes between updates.

```json
{"command":"make","cwd":"build","timeout":900,"idle_timeout":300}
```

For a long build or test, pass `mode:"background"` and keep the returned
`job_id`. Use `job_action:"status"` for state and exit code, `"output"` to read
the sanitized streams, `"wait"` to wait for completion, or `"cancel"` to stop
the job. On each output page, use the returned `next_stdout_offset` and
`next_stderr_offset` as the next offsets. Live output exposes completed lines.
The final line becomes available when the job ends. Linux jobs belong to the
current chat and Pi process. Pi stops them when that process exits or reloads.

Pi defaults the pager variables to `cat`, disables Git terminal prompts, and
requests unbuffered Python and color-free output. Explicit environment settings
take precedence. Bash commands from managed models receive a syntax check before
execution. Ordinary final Bash pipelines report failed upstream stages. A
producer closed early by `head` can still succeed. If a compound Bash command
finishes silently and its pipeline status could not be checked, the result
includes an advisory. A literal foreground sleep
of 30 seconds or more displays a reminder to use a short status probe.

The result labels stderr and keeps stdout-only output directly usable. Pi strips
terminal controls and overwritten progress frames from the preview. Long command
output retains the beginning and end, and `rehydrate_tool_result` can retrieve
the middle of the cleaned transcript. Raw overflow bytes are available in a
private temporary log.

Timeouts and cancellation send SIGTERM and allow one second for cleanup and
final output before SIGKILL. On Linux, Pi also looks for detached descendants
using process ancestry and an invocation-specific `PI_EXEC_ID`. A reparented
process that has left the group and discarded its tag can escape that check.

### Reading, editing and finding files

On Linux, `write_file` and `edit_file` stage regular-file changes next to the
destination. Publication requires write access to its parent directory. The tools
follow symlinks, retain file permissions and extended attributes, and report an
error for files with multiple hard links so every alias keeps the same contents.
Pi checks the file version before publication and serializes that step across
Pi processes. An external editor that writes after the final check can still race
with replacement.

`read_file` indexes text files from 1 MiB to 1 GiB on Linux. Default reads and
continuations using just `offset` share the index with explicit pages, including
the same line and byte truncation counts. `list_directory` quotes names with
control characters and marks directories, including symlinks to directories, with
a trailing slash.

The file-search guidance starts with a narrow directory, `literal: true` for exact
paths, symbols or errors, `context: 0` and `limit: 50`. Request nearby context as a
follow-up. `search_file_contents` accepts an ordered `globs` array, such as
`["*.ts", "*.tsx", "!**/vendor/**", "!**/build/**"]`, applied after any single
`glob`. Prefix a glob with `!` to exclude matches. Set `path` inside `.git`
to search repository metadata explicitly. Set `files_only: true` to return each
matching filename once with the same filters. In this mode `limit` counts files
(default 100, maximum 1,000), output is capped at 50KB, the search has a 20-second
deadline, and `context` is ignored. For line searches, overlapping context windows
are merged. Each source line appears once, and matching lines retain their line
numbers and match markers.

For searches that require `--no-ignore`, use shell `rg` with a narrow path
and a timeout. Apply traversal exclusions directly to the search to avoid
reading excluded files.

Model-issued Bash commands for `qwen-r9700` receive private `grep` and `find`
functions. Their built Rust engines perform qualified searches inside one native
process without Node, rg or fd startup. GNU remains the behavior contract:
unsupported options, actions, descriptors or other incompatible semantics retain
native GNU execution. If Rust was not built, grep can use its retained C
adapter or GNU and find uses GNU. These are finite qualified classes, not a claim
that every command is faster on every filesystem.

The functions stay local to the command shell. Child scripts, other providers,
user `!` commands, absolute paths and `command grep` or `command find` retain system
tools. Pipelines, loops and Bash subshells receive the adapters; other shell
languages receive no hook. No global executable, alias or PATH is replaced.

The standalone [grep2rg](https://github.com/Terrydaktal/grep2rg) and
[find2fd](https://github.com/Terrydaktal/find2fd) repositories own the engines and
full qualification suites. `pi-client` pins their runtime source and attribution
under `integrations/pi/search-wrappers`, composes their actual hooks in
`qwen-shell-search-wrappers.mjs`, and adds combined Pi/SDK checks. There is no
second Pi-specific grep engine to maintain.

See [Pi filesystem search](../../../docs/SEARCH_WRAPPERS.md) for source pinning,
Rust builds, provider scope and compatibility fallbacks. Run `/restart` to load
updated extensions. The model worker can keep running.
