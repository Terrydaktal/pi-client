The Radiance Pi launcher configures tools and operating preferences directly.
It passes `--no-context-files`, so Pi does not automatically load `AGENTS.md`,
`AGENTS.override.md`, or `CLAUDE.md` from its agent directory or project ancestors.

`integrations/pi/settings-radiance.json` provides these default tools:

```text
read, bash, edit, write, grep, find, ls,
search, fetch, extract, qwen_rehydrate_tool_turn
```

Pi's native `grep` and `find` use ripgrep and fd. The launcher explicitly loads
the web extension and `qwen-tool-turn-rehydrate.mjs` alongside the output
condensing, progress, compaction, and chat-cache extensions. Archived output can
therefore be inspected through the retrieval tool named in the condensed result.

The launcher merges defaults into each port's Pi settings at startup:

```text
~/.local/state/qwen-r9700/pi-remote/radiance-public-clean-candidate/
└── agent-<local-port>/settings.json
```

When `--local-port` is omitted, the launcher reserves the first available port
from 8012 through 8099. It checks both active TCP listeners and an owner-only
advisory lock, so independently started Pi processes cannot race onto the same
port. The selected port is printed before tunnel startup and again when the
backend is ready. `--local-port PORT` remains available when a script or debugger
needs a fixed endpoint. Zero-byte files under `port-locks/` persist for reuse;
the kernel lock is released automatically when the owning Pi launcher exits.

Existing settings take precedence over defaults. To customize a profile's tool
selection, edit its `defaultTools` array. Pi's explicit `--tools` and
`--exclude-tools` options can also be passed after the launcher's `--` separator.

`integrations/pi/qwen-radiance-operating-prompt.md` is loaded through Pi's native
`--append-system-prompt` option. It supplies bounded tool-use preferences, Git
preservation and commit rules, Python and shell workflows, installation and
privilege preferences, and source-verification guidance. The search and read
limits in this prompt guide the model; the existing output extension separately
condenses oversized results and retains their exact text in its archive.

The launcher supplies `UV_CACHE_DIR=/data/.cache/uv`. Hardware details are queried
when needed; the prompt identifies Pi's local workstation and the remote model
host separately. It has no dependency on the Codex instruction file.

Start a new process with `pi-remote-qwen-radiance` to load these changes. Adding
tools or changing the system prompt changes the cached request prefix, so an
existing conversation may need a fresh prefill. The disk snapshot format remains
the same.

Pi history is shared by model launchers within each development directory. New
sessions are written to `<cwd>/.pi/sessions`, independent of
`PI_CODING_AGENT_DIR`, so switching models does not create another history tree.
Use `--session last` to resume the newest session in the current directory; UUIDs,
unambiguous UUID prefixes, and absolute paths also remain supported. An absolute
path is the explicit way to open a session from another project.

`scripts/pi-session-history prepare` migrates standard legacy histories using
hard links, which give the files local names without copying their transcript
bytes. It rejects divergent filename collisions and ignores qualification stores.
The content-free `.pi/sessions/.identity.json` index records only the original
path, device, and inode. Radiance authenticates that metadata before retaining the
old cache and compaction-receipt identity, avoiding a cold rebuild solely because
the same inode was opened through its project-local path. The helper never opens,
parses, copies, hashes, or prints transcript contents.

The vanilla and Hauhau launchers resolve the same local selectors. Hauhau's older
single-link safety check permits a migrated two-link session only after
`pi-session-history verify` proves that the second name is the indexed legacy path.

The backend uses a 15-second round-robin scheduler when two different chats have
ongoing model requests. It parks the current request without freeing its logical
cache, swaps one packed cache image through pinned RAM, and resumes the other chat.
The V2 runner keeps two lightweight request-state slots but dispatches one sequence,
so the model does not execute the chats as a parallel batch.
The normal snapshot RAM arena is 18 GiB and remains useful between completed turns.
The disk tier also keeps only the newest 15-block changing tail for up to five chats
in a separate 6 GiB system-RAM journal. Immutable full-attention blocks are written
once; tails flush after about 8,192 new tokens and before eviction, clean backend
shutdown, compaction, or `/cache flush`.
Run `qwen-radiance-cache` to see queued/running/paused chat IDs, handover timing,
handover and tail RAM allocation, cumulative snapshot writes, disk usage, and NVMe health. These
records contain counts and identities, not prompt, response, reasoning, or tool text.

Compaction updates Pi's native spinner in place, with a running total and separate
timers for preparation, tokenization/prefix verification, HTTP request submission,
scheduler admission, GPU queueing, GPU cache-bank handover, cache lookup/restore,
physical prompt prefill, first-checkpoint-token generation, checkpoint generation,
validation and receipt saving, pending-tail flush, conversation commit, and old-snapshot
cleanup. Scheduler and physical GPU-bank telemetry determine the active predecode phase.
When another chat blocks compaction, the queue row names its 12-character cache ID;
same-chat generation replacement and RAM/GPU bank transfers have their own handover row.
The exact total, cached percentage, cached tokens, and physically prefilled tokens
remain visible while the checkpoint is generated. New Pi processes load the extension
and scheduler probe directly from this checkout; no backend restart is required.

Checkpoint generation allows up to 12,288 output tokens, raised from 6,144 after
verbose checkpoints hit `finish_reason=length`. The instructions still aim for
2,500–3,000 tokens. The actual limit is the smallest of 12,288, the model's output
limit, Pi's compaction reserve minus 2,048 instruction tokens, and the context
remaining after the exact checkpoint prompt is tokenized. Pi's default 16,384-token
reserve already accommodates this; compaction does not need to start earlier.
The spinner shows generated tokens against this limit, for example
`Checkpoint: 7,000 / 12,288 tokens`. Its `tok/s (3s)` figure uses the latest three
seconds of active generation, excluding preparation and observed GPU queue or
handover pauses. During a confirmed pause it shows the blocker instead of a rate;
after generation ends it removes the rate. Without a scheduler pause, a silent
stream's rolling rate falls to zero as its samples age out. Sparse token counters
are interpolated at the window boundary. Phase and total timers remain wall time.
The content-free timing receipt also records
the effective limit and a bounded completion reason, so a future truncation can be
diagnosed without opening checkpoint text. Exit and resume Pi on the same session,
then run `/compact` to retry with the larger budget. The installed Pi loader keeps
the imported `.mjs` module cached across `/reload`, so that command alone does not
activate this change. The backend can stay running. A truncated checkpoint still
cannot commit.

A saved checkpoint is not reported as committed until its old-generation tail has
been written, the candidate disk head has verified, and Pi appends the conversation
entry. With disk snapshots enabled, the commit stage includes the transcript flush;
cleanup then reports bytes reclaimed or a persistent cleanup-pending warning. A
tail or transcript flush failure retains the old cache and prevents that compaction
attempt from committing. Failed validation leaves the original transcript authoritative.
The breakdown disappears when compaction completes, fails, or is cancelled;
neither it nor successful cleanup stays pinned in the footer. A reused completed
receipt is explicitly labelled as requiring no new generation.

After a committed compaction, its collapsed chat entry retains the exact final
spinner total, for example `Compacted from 238,332 tokens in 1m 34s (ctrl+o to
expand)`. A context-free `qwen-radiance-compaction-timing-v1` entry links that
duration to the compaction ID, so the same value survives a session resume without
adding anything to model context or storing checkpoint text. On the first resume
after this feature is installed, a matching private `.progress.json` report also
backfills the latest completed compaction entry.

The most recent attempt's timing report is stored at
`agent-<local-port>/radiance-compaction-receipts/<session-hash>.progress.json`.
It contains stage durations, timestamps, token counts and outcome flags, with no
chat text, checkpoint text, tool results, title, or session path. Each attempt
replaces this small report for that chat. Other receipt JSON files remain private
and can contain checkpoint text; the `.progress.json` suffix identifies the
metadata-only report.

Restart Pi and resume the session to enable the native compaction-spinner patch;
`/reload` alone cannot update Pi's already-imported UI code. The installer reapplies
and authenticates the patch. Extension reloads clear any old pinned timing panel.
The launcher loads the extensions directly from this repository. This fix does
not change the ordinary system prompt, tools, model request prefix, or disk
snapshot ABI. The terminal marker may be a single
plain line or a Markdown bullet; missing, repeated, fenced, truncated, or
section-incomplete checkpoints still cannot commit.

Ordinary response progress separates model output from tool execution and binds
the current chat/generation hash to the backend's content-free fair-scheduler
status. Before the first token, it can report `request paused · another chat
<hash> has the GPU`, `queued for GPU`, `GPU active · preparing prompt/KV cache
X / Y tok`, or `GPU active · prompt ready; generating first token`. Response
headers alone do not claim a cache hit. While scheduler telemetry is starting or
unavailable, the row says that explicitly instead of guessing a backend cause.

After two seconds without a client stream update, Pi checks the same scheduler
state. A preempted request says `generation paused` and identifies the other
chat. A running request says whether its backend token count is advancing or how
long that count has remained unchanged, separately from the client-stream timer.
One SSH scheduler-status stream is shared by all Pi windows and sampled twice per
second. It transports only chat and generation hashes, scheduler states, and
token counts; it does not read or transmit prompts, responses, reasoning, tool
arguments, or tool results. This extension update loads with `/reload` while idle.

The working row says `generating edit arguments` with exact output counts, then
`applying edit 0s` with a fresh execution timer.
Other tools show their names and execution timers too. After two seconds without
a stream update, the rate is replaced by the specific scheduler and client-stream
state; for an edit, the subject is its buffered arguments. While output is active, speeds
appear as `60.0 t/s, 50.0 t/s avg`: the first is a trailing three-second average,
and the second is the existing average since first output, ending at the last
output update. The trailing window uses the available duration during its first
three seconds and interpolates the boundary between streamed token counters.
Both measurements reset for each model request and exclude the initial wait.
Tool execution shows its own timer, without output rates. Completed response,
snapshot cleanup and compaction messages do not stay in the extra footer row;
failures still produce notifications. `/reload` while idle clears old footer
messages and loads this extension update.

The Qwen XML parser buffers the array-valued `edits` argument while the model
generates its old and replacement text. The pinned backend repair lets these
empty parser deltas reach vLLM's continuous-usage path. Pi's adapter forwards
both empty-choice deltas with usage and usage-only frames to its agent loop and
progress extension. Counts come from generated token IDs on the server; the
repair preserves argument buffering, final JSON validation, choice indices,
and the existing rules for hidden reasoning and optional raw token IDs.

Restart Pi and resume the chat to load the installed adapter update. `/reload`
loads the extension labels but cannot replace the already-imported adapter.
The backend source repair takes effect when the backend restarts. Its runtime
binding changes while the compatible disk-cache data namespace stays the same.
`experiments/radiance-public/qualify_buffered_usage.py` checks the actual installed
vLLM parser and stream generator using synthetic engine output, with no model
requests or chat/file contents.

Thinking is included in the total output-token count and output rate. The current
Radiance chat-completions usage schema does not report a separate reasoning-token
count; Pi's adapter substitutes zero for the missing field. The progress display
omits the reasoning segment unless the provider supplies a positive count. It never
estimates that split from text.

The native footer shows context usage as `66,160 / 253,792 (26.1%)`, followed by
the existing auto-compaction indicator. Counts use comma thousands separators,
with no leading zeros or K/M abbreviations. The used count is Pi's current
context counter; newly added messages can be estimated between backend
responses. Immediately after compaction it remains
`? / 253,792 (?%)` until fresh usage is available. The installed runtime is
patched directly, and the Pi installer reapplies and verifies this formatting.
Restart Pi and resume the chat to load this native footer change.

The footer is one continuous line containing the directory, statistics, model,
thinking level and extension statuses. It wraps only at terminal width; no
separate directory, model or status rows are reserved, and nothing is truncated.
Immediately before the temperatures, Radiance shows a breakdown such as
`Cache ≈ GPU 60,000 · RAM 0 · Disk 6,000 · Cold 160 tok`. These are token coverage
estimates for this chat's current compaction generation, counted once by the
fastest available restore tier. GPU and RAM count complete cache coverage;
Disk counts additional coverage requiring disk reads, including restores assisted
by the buffered RAM tail. Cold is the remaining known context. They are not byte
sizes or an advance guarantee of a prefix hit after editing/branching the prompt.
Exact prefix matching still happens when the next request reaches the backend.
Once that request starts GPU computation, its remaining prompt tokens are prefill:
the initial cache restore has already finished. The shared probe then limits disk
coverage to the prepared prefix, so an older snapshot with a different token
prefix cannot make a live rebuild appear to be a disk restore. This also applies
while a request is parked in RAM for another chat's GPU turn. A queued async
restore can reserve a token count before loading it; that reservation is shown
as unknown GPU residency until execution starts. Idle and unadmitted requests
still show stored coverage estimates until the backend resolves their prefix.

Coverage refreshes once a second through the existing shared scheduler SSH
connection. Its read-only probe reads tiny counters and snapshot manifests,
checks published file fingerprints with `stat`, and never reads KV payloads or
chat transcripts. Manifest parsing is reused until metadata changes. Idle RAM
residency remains visible using the live backend's tail heartbeat. Missing,
stale, invalid or mismatched-generation information is not treated as a cold
cache; unknown amounts show `?`. No extra model request or snapshot write is made.

Junction temperature, edge temperature and fan speed follow as `36°C · 34°C · 25%`,
using AMD hwmon sensors on the backend host. All Pi windows for that host share
one persistent SSH sensor stream and one sample in `$XDG_RUNTIME_DIR`; each
window reads the same tmpfs sample and updates a heartbeat. Both shared monitors
exit after their final live Pi client disappears. A stale temperature sample is
omitted. The Pi installer authenticates the native footer patch, so loading the
continuous layout requires restarting Pi. Radiance does not need a restart.

Every Radiance chat now loads the recovery extension. When a normally completed
response ends in a colon without a tool call, it queues a hidden internal
continuation after the run ends, up to twice per real user message. A trailing
colon alone is sufficient, ignoring trailing whitespace, regardless of wording.
Explicit action announcements without a final colon retain the conservative
wording filter. Cancellation and queued user input take precedence; recovery
does not grant pending approval. It preserves earlier output and existing tool results.
It writes a hidden extension entry, with its reason and attempt count, rather
than a user `go ahead` message. This keeps the context prefix stable for caching
and the retry budget intact across reload. No recovery readiness/footer line is
pinned. Restart Pi to enable this in all projects; windows that already loaded
the extension can use `/reload` while idle.

The adjacent `↑`, `↓`, and `R` statistics sum uncached input, generated output,
and cached input tokens across the saved session, including recorded compaction
usage. The same cached prefix contributes again each time a request reuses it;
these totals are not the current context size or disk usage. `CH` is the cache
hit percentage of the latest assistant response's input, rather than a lifetime
average. `k` means thousand and `M` means million.

Validation on 7 September 2026 used the actual Pi launcher in RPC mode and
confirmed all 11 active tools, the appended preferences, and the uv environment.
A temporary project instruction file was deliberately present and was excluded
from the system prompt. This check made no model request. The existing 16
output-condensing and archive-retrieval tests also passed, along with ShellCheck
and shfmt verification.
