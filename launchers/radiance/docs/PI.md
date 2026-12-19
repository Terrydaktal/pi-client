# Pi and persistent sessions

Coherence supplies a patched Pi runtime, extensions and matching backend support.
The [Pi feature overview](../README.md#what-changes-in-pi) describes the user-facing
changes; this guide explains setup, counters and session behavior.

## Start or resume a workspace

Use an SSH host configured with the authenticated 327,952-token backend.
Run the launcher from the workspace whose history you want to use.

```sh
/path/to/vllm-coherence/scripts/pi-remote-qwen-radiance --remote user@gpu-host
/path/to/vllm-coherence/scripts/pi-remote-qwen-radiance --remote user@gpu-host --no-backend-start --session last
```

For the shared R9700, a new chat uses the model already loaded on the GPU.
When the GPU is empty, the default is `qwen4-35b-a3b-uncensored`. This applies
both to a fresh launch and to `/new`. An explicit model choice takes precedence.
The first command starts a new chat and starts the backend if needed. The
second resumes the latest session in that workspace, or opens a new chat
if the workspace has no saved sessions. `--continue` (or `-c`) also resumes
the latest session or opens a new one. Transcripts are
model-neutral files in `WORKSPACE/.pi/sessions`. A model change can reuse the
transcript, with cache state recomputed when needed. Add `.pi/` to the
workspace's `.gitignore` to keep transcripts private.

The launcher installs Pi 0.84.2 in private state and verifies its patched
runtime on reuse. SSH authentication must work noninteractively. The launcher
reserves an available local port for the API forward.
Progress, temperatures, tool condensation/rehydration, compaction, cache identity
and priority support load with the operating prompt. `--no-context-files` keeps
AGENTS files out of Pi's context. Internal loop interruption is not enabled by
the release launcher.

Edit [the desktop operating prompt](../integrations/pi/prompts/qwen-radiance-desktop-operating-prompt.md)
for normal Radiance Pi and [the Opsec operating prompt](../integrations/pi/prompts/qwen-radiance-opsec-operating-prompt.md)
for Pi-opsec. Desktop Radiance Pi refreshes its extensions, prompts, and bundled
tool dependencies on startup and `/restart`, including with `--no-install`.
It uses the installed SDK and backend configuration and reuses the same desktop
profile when its inputs match. `/reload` uses the profile of the open window.
Update the Pi-opsec bundle after editing the guest prompt.

`--no-backend-start` opens the exact saved session even if the GPU host or backend
is offline. `--reuse-existing` remains an alias. Remote authentication, the SSH
tunnel and kernel readiness run in the background. The interface shows
**Checking backend connection** while they run.
**Backend offline** is reserved for an observed stopped backend; stale status
or unsuccessful connection checks are labelled as unavailable. Reading
history, inspecting context and local commands remain available. Generation,
compaction and exact context token previews require the authenticated connection
and a ready model before sending conversation data.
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

With `--no-backend-start`, use `/backend status` to check readiness and
`/backend start` to bring up a stopped backend. Retry the request once the
connection is ready. On a desktop launch, the Python supervisor owns Pi and
the backend connection. For legacy Radiance it leases a dedicated port and
runs a short-lived Bash helper for authentication and warmup. Native models
such as Qwen4 connect through a private socket to the same supervisor.
Each native session holds an SSH channel for the shared forward. The last
session to disconnect releases the forward. `--preflight-only` fails when
remote authentication cannot complete.

## Recognize an older running Pi

The terminal title strikes only Pi's application label (`π̶`) when the running
client differs from the currently installed local client. Session and project
names remain readable. Replacing the SDK at the same version, retargeting its
launcher symlink, changing an explicitly loaded extension, or activating a new
Pi-opsec release can trigger the marker. This compares local installed code;
it does not query upstream releases or the model backend.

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

New launches load this monitor. Existing processes without it need one `/quit`
and relaunch first; detaching and reconnecting to a running Pi-opsec process keeps
that process. Subsequently a struck label means quit/relaunch to load the current
client. The model backend does not need restarting, and this display-only
extension adds no model prompt text, tools or conversation entries.

### Application build identity

The shared client manifest lives at `integrations/pi/client-manifest.json` in
the selected [Pi client checkout](DEVELOPMENT.md#installed-pi-clients).
Run `scripts/install-pi-coding-agent` to install the SDK and desktop profile.
Radiance sessions load the content-addressed profile selected by
`~/.local/share/qwen-r9700/pi/desktop/current`. Its `profile.json` lists the
installed files and hashes. Pi-opsec uses its guest's
`~/.local/share/qwen-r9700/current` selector and bundle manifest.

The installer writes `coherence-build.json` beside the installed
`@earendil-works/pi-coding-agent/package.json`. It records the SHA-256 inventory
of compiled Pi SDK JavaScript and the verified patches listed in the shared
client manifest. Apply or verify this metadata without reinstalling npm packages:

```sh
pi_client=$(scripts/pi-client-source-root)
"$pi_client/scripts/pi-build-manifest" --apply --runtime "$HOME/.local/share/qwen-r9700/pi/0.84.2" --patch-root "$pi_client"
"$pi_client/scripts/pi-build-manifest" --check --runtime "$HOME/.local/share/qwen-r9700/pi/0.84.2" --patch-root "$pi_client"
```

`--apply` requires the runtime patch checks to pass; it records the existing
installation and does not apply missing patches. Run `scripts/install-pi-coding-agent`
when the runtime itself needs patching.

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
Pi-opsec packages and verifies the same installed manifest inside its guest;
the guest process record belongs to that guest's runtime directory.

## Quit or restart Pi

`/exit` is an alias for `/quit`: it cancels active work and closes Pi through
its normal graceful shutdown, including session cleanup. It does not stop the
shared model backend.

`/restart` starts the latest installed Pi client in the same terminal and
reopens the current chat. Use it when Pi is idle. The shared backend keeps
running. To carry text into the reopened editor, use `/restart <draft>`.

## Inspect loaded tools

`/tools` lists the tools registered in the current Pi session, with their
descriptions and enabled or disabled status. It reads the live registry each time,
including tools from loaded extensions, so the list reflects the current session
rather than a configured default. This command runs locally, sends no model
request and does not change which tools are enabled. Normal Pi and Pi-opsec use
the same command through the shared Coherence extension.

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

`Total` and `Stopped` report elapsed wall time, generation, prefill, tool time
and overhead where measured. The turn prefill count sums uncached prompt tokens
across its model requests, including context replay and newly written cache
tokens. Cached reads are excluded. When that whole-request count is unavailable,
Pi uses the message and tool contributions it can account for. Estimated values
are marked `~`. Request startup and delivery phases remain available in the timing
diagnostics. The final timestamp is local completion time for `Total` and the
time Pi accepted the stop for `Stopped`.

An interrupted or failed turn retains its saved receipt. Context cache residency
in the footer describes the next request for the selected branch. GPU memory
usage is measured independently.

## Browse large reopened transcripts

In regular terminal mode, a large session opens at the recent transcript. When
Pi shows **Earlier transcript**, use `/history` to browse the active branch in
pages. Use the arrow keys or Page Up and Page Down to scroll, Home and End to
jump, Ctrl+O to expand tool output, and Escape to return to the editor. The
history view renders the saved tool calls, results and receipts for the current
page, including turns before a compaction checkpoint. Editor history and the
model's context still use their normal session projections.

## Control the backend from Pi

`/backend` and `/backend status` report the selected backend's status.
`/backend start` verifies the deployed release and waits for its API. For a
managed fleet model, startup defers if another model owns the GPU or the GPU
is occupied. An explicit `/model` switch can hand over from another managed
model. `/backend stop` for Qwen3.8 waits
for active requests to finish, flushes the buffered snapshot tails and sends a
graceful shutdown signal. It never force-kills the model or deletes caches.
These commands affect the shared backend used by all chats.

`/backend` displays a status snapshot with the host and local connection checks,
backend state and uptime, expected and observed model/release identities, GPU
temperatures/utilisation/VRAM, system RAM, active and queued requests, and this
chat's cache coverage. Cache coverage separates resident tokens from the durable
disk checkpoint. The scheduler's observed request state is shown; an exact
queue position is unavailable because the scheduler does not publish one.

Connection information includes the authentication/reconnection stage, last
successful readiness check, retry time and latest recorded failure when present.
Status checks use existing telemetry and bounded host reads; they do not send a
model request or add work to decode rounds. Start/stop still show one progress
line while the operation is pending.

A reachable host can report a stopped backend and current hardware information
even when Pi's model connection is down. A failed host-control or tunnel check
does not establish that the model stopped: its state is shown as unknown unless
confirmed. Last-known values are explicitly labelled with their age, and missing
or stale measurements are not presented as fresh zeroes. Host sample ages are
computed on the host so Pi-opsec's independent clock cannot make them appear fresh.

Start and stop run on the host under one lock, even when multiple Pi windows
request them. Pi reports progress; disconnecting the terminal does not cancel
the host operation. `/backend status` can check its outcome after reconnecting.
Pi-opsec uses the same commands through its fixed host bridge; it needs no GPU
host SSH access. Lifecycle control currently targets the legacy pinned Radiance
deployment used by `pi-remote-qwen-radiance` and Pi-opsec.

The backend retains up to three chat cache banks: one in VRAM and two in pinned
system RAM. Idle time does not evict them. A fourth chat replaces the least
recently used idle bank, and compaction replaces that chat's old generation.
Restarting the backend clears memory residency; restarting Pi alone does not.
RAM buffers are allocated at the first handover, with an 8 GiB system-memory
headroom check; empty slots are filled as additional chats use the backend.

## Read the footer

The footer is one continuous line that wraps to the available width. Its order is
workspace/branch → context → cache → GPU temperatures/fan → VRAM → Pi usage totals →
model/thinking level. Context usage and capacity use full comma-separated numbers,
followed by the percentage; there is no zero-padding or abbreviated context limit.

After compaction, the previous prompt's usage is invalidated. The context counter
shows `?` only until fresh provider prompt usage arrives, then includes the current
stream's output as it grows, before the answer is saved. Cache-read/write tokens
are included once; reasoning is already part of output. Zero, output-only, failed
or mismatched-model partials cannot restore a stale pre-compaction count. This
uses the existing stream updates without a tokenizer request or backend work.

| Cache counter | Meaning |
| --- | --- |
| `VRAM` | Estimated tokens currently reusable from this chat's GPU cache. |
| `RAM` | Additional cached tokens available from system RAM. |
| `Disk` | Tokens covered by the current verified disk snapshot. This backup coverage can overlap GPU/RAM. A full cache miss shows zero reusable disk tokens. |
| `Cold` | Tokens needing prefill according to the idle reuse check or estimated from live request telemetry. |

Consequently, **do not add all four counters together**. A memory-only tail can
make GPU coverage exceed Disk coverage. Compaction changes the generation being
reported; saved coverage for the previous generation is not credited to the new
checkpoint. Unknown or stale measurements appear as unavailable, not zero.

While idle, Pi checks the existing context once per cache and context revision.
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

The two temperatures are **junction, then edge**, followed by GPU load when available, fan percentage, and
`used / total GiB`. Temperatures turn yellow at 100°C, orange at 105°C,
and red at 110°C. Cold and junction temperature reserve space for extra digits
while this Pi session is working and use their natural width while idle. The
GiB pair reports the GPU's overall memory
allocation, including model weights and caches. The `VRAM` token counter above
describes this chat's cache.
When the backend is unavailable, Pi can still show fresh hardware readings.
These readings describe the backend host's GPU. They cannot identify a workload
or tell whether a different GPU is busy.
One file-locked probe per host/state reads temperatures, GPU load, fan and VRAM once per
second for all windows, including the Pi-opsec bridge. Scheduler/cache metadata
refreshes every 0.5 seconds without copying GPU buffers. The footer omits the
`Cache ≈` prefix and trailing `tok`. The middle dots `·` before the cache
counts and GPU temperatures and between the model and thinking level use the
same foreground as the workspace separator. Dots within cache counts and
sensor readings stay dim. A thicker `•` separates GPU memory usage from Pi's
usage totals.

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
The prefilled token count on these lines covers tool results. The `Message`
footer has the count for the user prompt and uses the same grouping for
`overhead`. Pi adds the startup subtotal at first output when the worker
sends its startup receipt. Older workers report that timing at the end of
the response. Reopening the chat restores the saved value.

The completed `Total` line has one full-width bottom row in the answer
background, including immediately before a new user message. The same rows,
indentation and recorded measurements appear when the chat is reopened.

All model tool calls display their full arguments in the same format as Pi
receives them. A structured argument can have a provisional preview while the
backend is still parsing it. Ctrl+O expands tool results.

Qwen generates native XML tool calls for new and resumed chats. The server
parses the XML and streams the tool name and JSON arguments to Pi. Saved chat
history keeps its structured calls and renders them as XML for the model on
the next request.

The portable backend retains tagged JSON (`serve --experimental-tool-json`)
and compact constrained JSON (`serve --compact-tool-json`) for experiments.
In six warm R9700 archive-search trials per format, native XML had a median
request time of 858 ms and compact JSON took 1,184.5 ms. Both produced the
requested call in all six trials. [Benchmark results](../benchmarks/results/20261203-compact-tool-json.json)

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

## Choose what stays in context

Run `/context` while the chat is idle to choose individual user or assistant
messages, whole turns, or a range of older messages. Excluded content stays in
the transcript with its original text colours, strikethrough, and a red
background. The picker can restore excluded content and clear the styling.
Any separate `/delete` marks still apply.
The picker shows reasoning, answers, tool calls and tool outputs separately.
Rows with the same message number share a selection.

| Key | Action |
| --- | --- |
| Up/Down, Home/End, Page Up/Down | Move through blocks, oldest first |
| Space | Select or deselect the highlighted message |
| `t` | Select or deselect the highlighted message's whole turn |
| `r`, move, `r` | Select a range |
| `o` | Select everything from the oldest message through the cursor |
| `a`, `c` | Select all / clear the selection |
| `e`, `s` | Exclude from context / restore to context |
| `h`, `H` | Exclude / restore selected assistant thinking only |
| `u` | Undo the last pending change |
| `p` | Count the exact rendered prompt through the CPU tokenizer |
| Enter, Escape | Save / cancel all pending changes |

Actions use the highlighted message when none are selected. Selecting a tool call
or result for exclusion includes its entire assistant message and all of that
message's tool results. Restoring any member restores the group. Thinking-only
changes leave the calls, results and prose intact. An explicit thinking restore
can undo an earlier `/purge-thinking` decision for that message; purging again
excludes it again. Future thinking remains retained on the Radiance provider.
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

`/delete last` excludes the latest user message, reasoning, tool call, or
answer from model context. The original stays in the saved chat with its
text colours, strikethrough, and a red background. Deleting a tool call
also excludes its result from context.
Run `/delete last 5` to mark the five most recent blocks, skipping any
already marked. If fewer remain, Pi marks all available blocks. A compaction
summary created before the deletion may still contain information from a
marked block.

`/undelete last` undoes the most recent active block deletion. Run
`/undelete last 5` to undo up to five in reverse deletion order. Run
`/undelete all` to restore every currently deleted block on this chat branch. Restored
blocks return to normal styling and rejoin the active model context when
they fall within the retained history. A restored tool call brings back its
result. Separate `/context` selections still apply.

The first request after a change may need to rebuild the changed cache prefix.
The input draft is not cleared. Invalid saved decisions or unsafe tool pairing
block the provider request rather than silently restore excluded history.
Restart Pi once after installing this feature to load its context-safety runtime
patch; `/reload` alone cannot replace a running runtime. No backend restart is
needed. On `pi-opsec`, exit Pi with `/quit` and reconnect; detaching its terminal
leaves the old Pi process running.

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

## Snapshot reuse and disk writes

Snapshots bind chat identity, compaction generation, token prefix and compatible
runtime identity. The backend reuses compatible GPU state, restores parked RAM
state or loads compressed disk state before computing the missing suffix. An
incompatible snapshot cannot substitute for fresh computation.

Tool continuations preserve the generated assistant prefix rather than rebuilding
it with different tool-call spacing. Reuse verifies the old messages, model,
tokenizer, template and configuration, then checks a private canonical-prefix
witness and the actual streamed assistant/tool fields. JSON serialization alone
may differ; argument values and string contents must remain unchanged. The
current full render must still extend that same canonical prefix, so a new
instruction that changes historical thinking or template controls cannot silently
reuse the previous prefix. Repeated tool turns retain the entire authenticated
generated prefix. Unsupported or ambiguous cases keep the normal rendering path.
The shared template and snapshot data layout are unchanged.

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

Open [`aimgr llm cache`](radiance-cache-cli.md) on the desktop for both workers.
Use `aimgr llm cache --model qwen4 list` for the native store alone. Qwen4 manifests
retain saved token counts while unloaded. Confirmed prompt reuse still depends
on the current chat, model and tool definitions.

For detailed Qwen3.8 inspection and maintenance use the vLLM subcommand.

```sh
aimgr llm cache vllm
aimgr llm cache vllm --once
aimgr llm cache vllm show CHAT
aimgr llm cache vllm purge-tests --dry-run
aimgr llm cache vllm audit
```

The inventory separates current disk usage from cumulative **disk traffic**, and
shows saved token/block coverage, handover/buffered-tail RAM, active Pi processes
and ports. Audit exposes incomplete/duplicate snapshots and failed cleanup. Its
`--help` documents explicit flush and generation-cleanup operations.

`purge-tests` removes snapshots labelled **Synthetic release smoke** or
**Synthetic relay probe** in a qualification directory. It skips tests with
active requests, a GPU/RAM bank or a pending snapshot tail, as well as busy chat
locks; real chat snapshots and transcripts are preserved. A tiny deletion marker,
lock and write counter prevent late writes from recreating purged generations.
An interrupted purge can be retried safely.

The header reports **lifetime disk traffic** across every data ABI, including
deleted chats. It combines each chat's durable `io.json` counter with numeric
history in `snapshot-retirements.json`, counting overlapping copies only once.
Deleting a test cache, retiring an ABI or compacting a chat does not reset this
total. Counts start when write tracking began, exclude metadata/unfinished writes,
and cannot recover unrecorded history from a cache deleted manually. Reading the
history adds no new recording or synchronization to backend generation rounds.

In a terminal, `qwen-radiance-cache` opens a full-screen dashboard. It reads the
same shared `telemetry-v1.json` snapshot as Pi every **100 ms**, displaying each
chat's GPU/RAM/disk/cold and context token counts, scheduler phase, disk sizes and
traffic, plus the shared GPU temperatures and fan percentage.
Chat names form the first column, state the second, followed by the chat ID/ABI
and token counters. The same name/state ordering is used in single reports.
It registers as another consumer of Pi's existing locked monitors, so opening
several dashboards and Pi windows does not multiply scheduler or hardware probes.
Cache and temperature source timestamps retain their original cadence; a faster
screen refresh does not make those probes run more frequently.

The state column shows **CACHED** when there are no cold tokens, **PARTLY CACHED**
when some context is cached and some is cold, and **COLD** when all context needs
processing. One cold token is enough to show PARTLY CACHED; a response can leave
its final sampled token unprocessed. Missing or stale counters show **CACHE
UNKNOWN**. Active request phases and audit warnings/errors remain visible.

**CHECKPOINT PENDING** is a separate flag for processed state buffered in the snapshot
tail but not yet published as a complete disk checkpoint. A chat can therefore
show `CACHED · CHECKPOINT PENDING`, even while idle or outside the GPU. Saving normally
waits for 8,192 additional processed tokens or a forced flush. Live restore and
durable-head counters clear this flag when publication completes, without waiting
for the next disk inventory. The single-report audit's SAVED label describes the
published checkpoint's health rather than full current-context coverage.

Disk sizes, disk-traffic totals, Pi process metadata and audit results refresh
in one background scan every **30 seconds**, with their age shown. This scan
does not block the live display, read model tensors or change any snapshots.
Press **q/Escape** to exit, **arrow/Page keys** to scroll rows and columns,
**r** to request an inventory refresh, or **i** to expand audit issues.
`--once`, `--json` without `watch`, and redirected output retain a single report.
For a live JSON stream use `watch --json`; `--telemetry-state PATH` selects an
explicit Pi telemetry directory, and `--interval` can slow the default 100 ms read.

## Concurrent chats and priority

Normal scheduling lets the active chat finish a model response. When it invokes
a tool, a two-second grace period allows a fast result to continue on the same
GPU bank; a longer tool gives a waiting chat a chance to run. This reduces
handover delays during short tool calls. A handover preserves compatible cache
state in RAM when available, and each waiting window reports the owner/phase.

`/priority` shows the chat's setting. It defaults to 0 and is saved per chat:

- `/priority 0`: normal scheduling.
- `/priority 1`: acquire at a normal response/tool boundary, then hold the GPU
  through tools until the answer finishes, ahead of lower-priority chats.
- `/priority 2`: request preemption of a lower-priority owner at the next safe
  GPU step, then hold through tools until the answer finishes.

Pi reads the maximum priority advertised by the Qwen4 service. Qwen4 releases
with mid-response handover support all three levels. Older Qwen4 releases
support levels 0 and 1.

Equal priorities retain normal scheduling. An answer includes all its provider
requests and intervening tools. Ownership is released after the whole answer
settles, and does not end at each individual tool call or compaction.

## Tool-output archives and backend errors

Oversized tool outputs get bounded context views after the full result is saved
to an authenticated archive. `rehydrate_tool_result` retrieves exact line ranges
or literal matches, preserving access to evidence without resending every large
tool output on every request.

Every failed Qwen provider request automatically collects bounded backend and
host evidence, including HTTP, incomplete-stream and connection failures.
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

Completed backend requests also append one content-free termination record to
`/dev/shm/qwen-radiance-fair-public-stops.jsonl` on the GPU host. It captures the
core status before cleanup: EOS, configured stop token/string, output/context
limit, abort, error, repetition, or an explicit unknown cause. Records contain
hashed request/chat/generation identities, the completion timestamp, token
counts, limits, sampling settings and final round/acceptance counts. They never
contain token IDs, stop strings, prompts, answers or tool arguments.

To inspect recent terminations without opening a transcript:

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
work on subsequent generation rounds. The existing phase feed remains unchanged,
so currently running Pi and VM readers keep their round/acceptance counters.
A running backend needs the normal
runtime-package update and restart to load this recorder; Pi needs no reload.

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

Use `/backend status` to inspect the authenticated backend. If it is stopped,
use `/backend start` and retry once it is ready.

A new Coherence installation uses its own snapshot namespace. It does not
automatically import another backend's KV files. State/arithmetic compatibility
must be established before such a migration can reuse model state.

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

The functions are not exported: child scripts, other model providers, user `!`
commands, explicit `/usr/bin/grep/find` and `command grep/find` retain system
tools. Pipelines, loops and Bash subshells receive the adapters; other shell
languages receive no hook. No global executable, alias or PATH is replaced.

The standalone [grep2rg](https://github.com/Terrydaktal/grep2rg) and
[find2fd](https://github.com/Terrydaktal/find2fd) repositories own the engines and
full qualification suites. `pi-client` pins their runtime source and attribution
under `integrations/pi/search-wrappers`, composes their actual hooks in
`qwen-shell-search-wrappers.mjs`, and adds combined Pi/SDK checks. There is no
second Coherence-specific grep engine to maintain.

See [Pi filesystem search](SEARCH_WRAPPERS.md) for source pinning, Rust builds,
provider scope, compatibility fallbacks, explicit historical C/JS experiments,
verification commands and measurement boundaries. Existing Pi processes need a
quit/relaunch to load updated extensions; the inference backend does not need
restarting for these changes.
