# Pi client

This fork of Pi v1.8.0 adds persistent coding sessions, control over model context,
managed inference through [aimgr](https://github.com/Terrydaktal/aimgr) and a terminal
interface for long tool calls. Desktop Pi and Pi Opsec share the SDK and extensions.
The launcher supplies the connection, operating instructions and optional tools.

[Client guide](docs/PI.md) · [Desktop setup](launchers/radiance/README.md) ·
[Build and verify](#develop-and-package) · [Compare with upstream](#compare-with-upstream)

## What this fork adds

The baseline is the upstream Pi v1.8.0 release, `867444aa6`, recorded in [FORK-BASE](FORK-BASE) and
the [client manifest](integrations/pi/client-manifest.json). This inventory covers the functional,
configuration, build, test and repository changes grouped by impact.

**Pi source** means a change compiled into the Pi CLI, SDK, provider, or TUI. **Extension** means a
module loaded by a client profile. **Profile** means a choice of tools, prompts, or settings.
**Integration** means the launcher or an interface to a companion service, terminal or extension.
**Build and tests** covers packaging, provenance, developer fixtures, and compatibility code.

[Sessions and compaction](#sessions-context-and-compaction) ·
[Managed inference](#managed-inference-scheduling-and-request-recovery) ·
[File and command tools](#files-commands-and-recoverable-tool-output) ·
[Web and media tools](#web-archive-media-and-operating-profiles) ·
[Terminal](#terminal-rendering-navigation-and-responsiveness) ·
[Telemetry](#progress-timing-and-resource-telemetry) ·
[Deployment](#build-identity-upgrades-and-deployment) ·
[Verification](#compatibility-experiments-and-verification)

### Sessions, context, and compaction

- **One project history across models (Pi source, integration).** Sessions default to model-neutral
  JSONL files under `.pi/sessions`. `--session last` opens the newest project chat or starts one if
  the project is empty. Legacy histories can be hard-linked into the project without copying
  transcript data. A content-free identity map preserves existing cache associations, and the
  migration tool rejects conflicting or unsafe files. Reopening the chat and reusing a model cache
  are independent operations. [Session manager](packages/coding-agent/src/core/session-manager.ts) ·
  [Project history helper](scripts/pi-session-history)
- **Recoverable transcript writes (Pi source).** Pi journals the user submission before inference,
  saves partial assistant and tool state in source order, and preserves the selected branch.
  Cross-process locking, last-write and branch checks, partial-tail recovery, sync-to-disk, and
  guarded writes make it harder for a crash, interruption, or second process to lose a turn.
  Read-only operations can inspect the session without altering its JSONL.
  [Session journal](packages/coding-agent/src/core/session-manager.ts)
- **Reversible context selection (extension, Pi source).** `/context` opens a full-screen picker
  that adapts to the terminal size. Separate rows show reasoning, answers, tool calls and tool
  outputs with token estimates. Use the arrow keys to preview a block and `?` for shortcuts.
  - **Select** messages, whole turns or ranges. Press `a` for every message in the active context
    or `b` for every block of the highlighted type, including rows off screen. Press `c` to clear.
  - **Exclude or restore** with `e` or `s`. Selecting **Reasoning** with `b` limits edits to
    reasoning. Other types act on whole messages and keep tool calls paired with their results.
    From any row, press `a`, `h`, then Enter to exclude all current reasoning and keep future
    reasoning, answers and tool exchanges.
  - **Review** the estimated token change before saving. Press `p` for exact prompt counts on
    supported backends without generating a reply. Enter saves and Escape cancels.
    Use `/context status` to inspect exclusions and `/context undo` to reverse the last saved edit.

  Exclusions follow the active branch through requests and compaction. Pi keeps the original
  transcript and honours exclusions saved by older versions. Existing checkpoints can still
  contain information from an excluded block.
  [Context picker](integrations/pi/qwen-context.mjs) ·
  [Context policy](integrations/pi/qwen-context-policy.mjs) ·
  [Context controls](docs/PI.md#choose-what-stays-in-context)
- **Plans that survive a long chat (extension).** `/plan [on|off|execute|show|clear]` and
  `manage_task_plan` keep a goal, ordered steps, status, files, constraints, notes, and evidence IDs
  in branch-scoped snapshots. The model can create, update, revise, inspect, or clear a plan. It
  gets paged detail and one bounded live context view, rebuilt after compacting or reopening. Source
  exclusions remove dependent plan fields and stale copies. The user controls read-only planning and
  can resume execution. The dispatch gate admits known read tools and a narrow set of parsed
  read-only shell commands, checking tool provenance as well as names. This keeps planning state
  useful without allowing the model to turn execution back on.
  [Task plan contract](docs/PLAN_MODE.md)
- **Source-linked checkpoints (Pi source, extension).** Manual, threshold, overflow and
  pre-tool-continuation compaction keep the original transcript and project a checkpoint plus recent
  messages. The default `PI_COMPACTION_VARIANT=structured` carries bounded requirements,
  corrections, scoped permissions, observed results and unresolved calls with source IDs. It
  restores the current plan, respects later corrections and revalidates exclusions. The legacy path
  adds bounded workspace observations, file changes, process or job references and task state. The
  `prompt` and `baseline` variants let maintainers compare the guidance and record projection
  independently. [Compaction code](packages/coding-agent/src/core/compaction/) ·
  [Continuity records](integrations/pi/qwen-compaction-records.mjs)
- **Compaction can finish without a usable model reply (Pi source, extension).** The optional Resume
  outline guides free-form prose. Pi accepts prose with any combination of headings, status and next
  action fields. A completion marker is optional. Pi removes unknown citation annotations and
  renders model protocol tokens as text. If there is no model, authentication fails, the service is
  offline, or the summarizer gives no usable output, Pi can save a bounded local checkpoint from
  eligible transcript excerpts and an earlier summary. **Compacted locally** and the partial
  checkpoint marker make that fallback visible. A repeated `/compact` with no older history finishes
  quietly. Cancellation and an intervening branch change still protect a pending save.
  [Local compactor](packages/coding-agent/src/core/compaction/compaction.ts) ·
  [SDK checkpoint adapter](integrations/pi/qwen-stock-compaction.mjs)
- **Fit the successor using its actual context (Pi source, extension).** The fit check includes the
  projected system prompt, current tools, recent history, and queued user text. It uses exact
  managed token counts where available and estimates when the built-in check cannot reach the
  tokenizer. It can archive a retained tool result by its session entry ID, move the cut to a whole
  tool group or message boundary, and shorten the summary. If the pending request still exceeds the
  model’s window, Pi saves the checkpoint and holds the automatic retry or queued send. The work
  stays recorded even when the next request has to wait.
  [Successor projection](packages/coding-agent/src/core/compaction/successor.ts) ·
  [Session admission](packages/coding-agent/src/core/agent-session.ts)
- **Reuse the conversation cache during compaction (extension, Pi source, integration).** Pi appends
  one checkpoint instruction to the current conversation when the engine can count the prompt
  and report saved prefixes for supported engines. Muse confirms actual reuse during prefill and reports newly saved prompt tokens when a snapshot completes.
  Pi keeps the system prompt, active tool schemas and context selections. If reuse cannot be measured,
  less than half the prompt is cached or fewer than 2,048 tokens remain, Pi uses the same structured
  checkpoint instructions with just the older history. Desktop and Opsec release checks replay
  warm and cold requests for each capable registration and check the standalone path for the rest.
  Alt+C saves the visible draft as an incomplete checkpoint. Esc cancels the compaction.
  The direct Qwen3.8 backend retains its authenticated token continuation, snapshot and receipt checks.
  [Conversation reuse](integrations/pi/qwen-stock-compaction.mjs) ·
  [Managed compaction adapter](integrations/pi/qwen-radiance-compaction.mjs) ·
  [Backend profiles](integrations/pi/pi-backends.mjs)
- **Catch mistyped slash commands locally (Pi source).** Pi resolves built-in commands,
  extension commands, enabled skills and prompt templates before sending text that begins
  with `/`. An unknown command shows an error and stays out of the model request and queue.
  [Command handling](packages/coding-agent/src/core/agent-session.ts)
- **Keep useful work when a turn stops (Pi source, extension).** Escape can cancel pre-send
  admission, inference, tool continuation or compaction. Pi keeps accepted output and observed tool
  results and records the real stop. The supported same-model legacy path can carry interrupted
  reasoning and prose into a later projected request while omitting unexecuted calls and honoring
  context exclusions. At the supported stream limit, an automatic checkpoint can resume one
  validated interrupted assistant turn without inventing a user message or tool result. RPC `abort`
  also waits for manual compaction and returns unsent steering and follow-up drafts in `data.queued`. [Agent session](packages/coding-agent/src/core/agent-session.ts) ·
  [RPC abort](packages/coding-agent/src/modes/rpc/rpc-mode.ts)

### Managed inference, scheduling, and request recovery

- **Open a chat before its model is ready (extension, Pi source, integration).** The installed
  catalogue supplies model identities, limits and capability checks for Qwen and Muse Glimmer.
  The editor, history and local commands work while the service is cold or offline. Requests
  and exact counts need a verified worker. Startup distinguishes unavailable,
  parking, loading, waiting, and ready states where reported. Authenticated supervisor and service
  receipts tie readiness to the expected model, endpoint and build. The launcher only attaches to an existing
  worker on entry, including a fresh chat, `/new`, a restart or an explicit `--model`.
  The older `--no-backend-start` and `--reuse-existing` flags remain accepted.
  [Backend capabilities](integrations/pi/pi-backends.mjs) ·
  [Connection](integrations/pi/qwen-radiance-connection.mjs)
- **Select and load models independently (extension, Pi source, integration).** On desktop and
  Opsec, `/model` saves the chat's selection. Opening a saved chat and choosing a model leave the
  GPU worker alone. The footer uses the normal colour for a ready model, yellow during transitions
  or uncertain availability, and red for a confirmed mismatch, unloaded model or failure.
  The [shared status check](integrations/pi/aimgr-status.mjs) drives the footer and checks
  the selected deployment again before sending. On a mismatch
  Pi keeps the draft and shows the required and loaded engines and models. Run `/load` to request
  the selected model on the shared GPU, then send the message again.
  Loading never sends a draft. With automatic selection enabled, a fresh desktop chat prefers
  a verified resident model, then the configured Qwen4 default. If the GPU is empty, the
  selected model stays unloaded until you request a load. Explicit model
  choices take precedence. Desktop and Opsec also offer Muse Glimmer 1.5 30B Abliterated
  for text and images. The [aimgr client](integrations/pi/aimgr-models.mjs) checks the
  worker identity in the load response. Opsec routes all three choices through its restricted
  local relay, including Qwen3.8 in standard chat mode. The desktop model list annotates
  or groups managed choices. The supervisor handles connection leases and can reuse a shared
  SSH forward. aimgr handles GPU admission and worker lifecycle.
  [Model switching](integrations/pi/qwen-model-switch.mjs) ·
  [Model picker](packages/coding-agent/src/modes/interactive/components/model-selector.ts)
- **Shared chat behaviour (extension, integration).** Desktop and Opsec use the
  [managed chat registry](integrations/pi/managed-chats.json) and
  [engine adapters](integrations/pi/pi-backends.mjs) for model selection, structured checkpoints,
  recovery of announced tool calls, exact text prompt counts, progress and scheduling.
  Register compatible workers with `aimgr model add`. The desktop installer reads
  `~/.config/aimgr/managed-chats.json` when present and uses the bundled
  registry when no local catalogue exists. Several models can share a provider.
  Opsec accepts only the subset approved by the operator-installed relay.
  Update the relay allowlist before syncing a newly approved model. The Pi release checks
  replay synthetic gateway streams through the installed SDK on both transports.
  The [stream reader](integrations/pi/qwen-transport-diagnostics.mjs) reads
  request-scoped `usage.aimgr` measurements for generated blocks, message and tool
  prefill, KV placement and speculative decoding. Aimgr derives verification
  intervals and three-second acceptance from engine counters. Older Radiance
  streams can still supply native receipts. The release check removes legacy
  fields from managed gateway fixtures before replaying both transports.
  Every managed model uses the [same cache footer](integrations/pi/chat-cache-footer.mjs)
  on desktop and Opsec. The four fields are VRAM, RAM, Disk and Cold, in that order.
  The bundled Glimmer deployment uses `activeKv: "gpu"` and `diskSnapshots: false`.
  Explain that restriction in `limitations.diskSnapshots`. A worker without speculative
  decoding must set `speculativeDecoding: false` and explain it in
  `limitations.speculativeDecoding`. Unknown limitations, empty reasons and attempts
  to waive core features fail validation. Cache placement can be GPU, RAM or unknown.
  Snapshot-capable runners can also report a session-scoped prefix preview.
  Glimmer reports processed prompt tokens during prefill. Cold falls to zero during
  generation. A **last measured** reading describes the previous request’s input at
  decode time. The next prompt can have different cache coverage.
- **Backend controls and actionable failure reports (extension, integration).** `/backend` opens
  with aimgr status, uptime, the connection route and the shared request queue.
  The **GPU** and **CPU** sections each count loaded and loading models.
  Each **Deployment** under a device shows the model ID, activity, uptime
  and request counts when available. For example, you can see EasyOCR
  processing a request on the CPU while Glimmer is idle on the GPU.
  The GPU section reports card-wide VRAM usage, utilisation, power, fan speed
  and temperatures. GPU deployments include allocated VRAM, GPU policy,
  adapter, engine, upstream engine, quantisation, drafter, drafter quantisation,
  context limit and KV precision where applicable. The CPU section shows
  host utilisation and system RAM when aimgr supplies them. Worker RAM (RSS)
  measures the main process and can include memory shared with other workers.
  Startup time and KV occupancy appear when measured.
  Active work adds queue waits, prefill progress, generation speed, speculative
  acceptance and round time where available. Loading and GPU handovers report
  their current stage or reason. `/backend details` adds package revisions,
  weight location and size, service PID and port, draft and cache configuration,
  GPU clocks, VRAM safety reserve and estimated capacity for additional GPU work,
  manager CPU and memory use, inference counters, HTTP latency and sample ages.
  Both commands are read-only. A chat-only connection can
  show the serving model but cannot request host diagnostics.
  Pi uses aimgr's live identity when available. A restricted relay can use the
  installed catalogue. A conflicting build suppresses the catalogue identity.
  Desktop Radiance profiles also support start and stop where the launcher provides control.
  Qwen4 stop uses the shared SSH tunnel and aimgr’s worker API. Direct Qwen3.8 flushes
  snapshots during graceful shutdown. Generic chat workers and restricted relays use
  `/backend` for status and `/load` for GPU handover.
  `/backend-error` retrieves bounded related diagnostics. Ordinary
  connection and inference failures distinguish the local relay or tunnel from backend or model
  errors when evidence is available, and discard unrelated host events. The user can see whether the
  next action is starting the service, waiting for admission, or investigating a failed request.
  [Worker identity and readiness](integrations/pi/aimgr-status.mjs) ·
  [Backend controls](integrations/pi/qwen-radiance-backend.mjs) ·
  [Error diagnostics](integrations/pi/qwen-radiance-errors.mjs)
- **Per-chat priority for the whole answer (extension, Pi source, integration).** `/priority`
  persists the selected level in the chat. Level 0 uses ordinary scheduling, 1 gives precedence at
  supported admission boundaries, and 2 can request safe preemption on workers that advertise it.
  Desktop Pi and Pi Opsec discover scheduling through `/v1/chat/scheduling?model=<id>`.
  Pi renews the lease through tool calls and releases it when the answer settles.
  The default aimgr queue supports levels 0 and 1 and briefly reserves a slot between
  tool calls. Engines with native scheduling advertise their own supported levels. [Priority integration](integrations/pi/qwen-radiance-priority.mjs)
- **Managed cache controls (extension, integration).** The legacy snapshot profile relates cache
  generations to the verified transcript and model, can report saved or resident cache state, and
  offers `/cache flush` to persist the current tail. Native Qwen4 uses its own session labels, exact
  prefix preview and tokenizer path, and tracks prefetch by session, model and worker boot, with
  retries for temporary failures. Lost cache can make a request slower while the underlying chat
  remains available. [Legacy cache](integrations/pi/qwen-radiance-cache.mjs) ·
  [Native cache preview](integrations/pi/qwen4-cache-preview.mjs)
- **Provider transport that exposes the real request (Pi source, extension).** The OpenAI-compatible
  layer supports a request-projection API for counts and previews, session and prefix lineage,
  streaming usage and native phase metadata, cache read/write and reasoning counts, observed
  sampling parameters, and original stop reasons. It checks cancellation during setup and streaming,
  handles progress chunks without text, and preserves safe content through interrupted or malformed
  output. For the supported legacy profiles the backend can derive the ordinary completion allowance
  from its exact prompt budget. `/sampling` shows configured and observed values when the worker
  supplies them. [OpenAI adapter](packages/ai/src/api/openai-completions.ts) ·
  [Transport diagnostics](integrations/pi/qwen-transport-diagnostics.mjs)
- **Recovery from incomplete tool intent (Pi source, extension).** Streaming argument handling
  validates complete values before executing a tool. Supported managed sessions can request a
  bounded follow-up when an answer announced a tool action and ended before issuing the call. The
  previous output stays in the history. Compatible legacy requests can reuse their verified prefix.
  Recovery uses bounded request-only guidance, distinguishes attempted calls from observed results,
  and avoids repeating executed calls. Broader structured-output recovery is opt-in for exact
  sessions and projects through the local recovery configuration.
  [Recovery extension](integrations/pi/qwen-searchtool-recovery.mjs) ·
  [Recovery settings example](integrations/pi/qwen-recovery.example.json)
- **SDK hooks for lifecycle and evidence (Pi source).** New or extended hooks expose pre-send and
  model-selection gates, request and transport phases, tool argument updates, appended entries, live
  context and tool provenance, compaction counts and outcomes, and final `agent_settled` after all
  work has finished. This lets the extensions implement these controls against Pi’s real execution
  boundaries. Print and JSON modes can run informational commands such as `/tools`,
  `/context status`, `/plan show`, and `/qwen-timing` locally, emitting plain output or
  `notification` events without repeating an old answer.
  [Extension API](packages/coding-agent/docs/extensions.md) ·
  [Print mode](packages/coding-agent/src/modes/print-mode.ts)

### Files, commands, and recoverable tool output

- **Clearer tool names and selection (extension, profile, Pi source).** Managed profiles select
  descriptive file and shell names so the model can tell reading, searching, editing, local
  commands, and remote Windows work apart. The SDK’s inherited tool descriptions can also be
  clarified independently through `pi-builtin-tool-descriptions.ts`. `/tools` prints registered
  names, descriptions, and enabled flags locally. The profile, CLI filters and extension activation
  choose which tools the model gets. The shared Radiance settings leave the HTTP idle deadline
  disabled so the worker can handle long requests. Stored tool calls can retain their historic names
  while the outgoing projection normalizes native aliases and older web, archive, plan, session and
  Windows names. This lets old chats continue through the current tool registry.
  [Tool names](integrations/pi/qwen-tool-names.ts) ·
  [Tool descriptions](integrations/pi/pi-builtin-tool-descriptions.ts) ·
  [Historical compatibility](packages/coding-agent/src/core/tool-name-compatibility.ts)

| Native tool | Managed tool | Fork behavior and benefit |
| --- | --- | --- |
| `read` | `read_file` | One-based line paging, image detection and Pi’s image-resize setting. The Linux SDK shares a sparse bounded line index between native and managed reads of eligible 1 MiB–1 GiB files, avoiding repeated scans for high offsets. |
| `edit` | `edit_file` | Apply multiple disjoint `oldText`/`newText` replacements with unique matches. Pi tries exact matching before its whitespace and Unicode normalization fallback. Large edit planning can run in a worker and the result shows a focused diff. |
| `write` | `write_file` | Write a new file or replace its full UTF-8 contents, create missing parent directories, and report bytes written. The preview streams the proposed content. |
| `grep` | `search_file_contents` | Use ripgrep directly for literal or regex searches, line numbers, merged context, ordered globs and exclusions, and a bounded `files_only` mode. |
| `find` | `find_files` | Use fd directly for bounded path discovery by glob, with relative results. |
| `ls` | `list_directory` | Show sorted immediate entries including hidden files, quote control characters, and mark directories and directory symlinks. |
| `bash` | `run_shell_command` | Run local commands with the configured shell, command prefix and session environment, and follow foreground or background outcomes. |
| `powershell` | `run_remote_windows_command` is separate | Local Windows PowerShell is inherited from Pi. Managed profiles exclude the local native tool and supply a distinct SSH tool for Windows hosts. Standalone Pi can still use its native tool names. |

- **Batch reads without racing writes (Pi source, extension).** In a mixed parallel batch, adjacent
  tools that explicitly allow concurrency run in groups of up to four. Ordered or undeclared actions
  still divide those groups. The managed read, search, find and list tools use this to overlap
  inspection while edits and commands maintain source order. Completion receipts can appear as
  individual calls finish, while persisted results follow the tool-call sequence. The global
  sequential execution setting still applies. [Agent loop](packages/agent/src/agent-loop.ts)
- **Safer managed file publication (extension, Pi source).** On Linux, managed edits and writes
  stage a regular file next to its destination, follow supported symlinks, preserve permissions and
  extended attributes, and reject multi-link targets. They coordinate between Pi processes and check
  for a stale target before replacement. Unique edit matching and off-thread planning keep large or
  ambiguous edits from blocking the terminal or touching unintended text. The ordinary SDK also
  shares the improved read, edit, rendering and result plumbing.
  [File mutation](integrations/pi/qwen-file-mutation.mjs) ·
  [Edit planner](packages/coding-agent/src/core/tools/edit-plan-worker.ts)
- **Bounded dedicated search (extension).** The direct rg/fd paths respect normal ignore rules and
  stop at byte, match, path, and time caps as applicable. Text search defaults to 100 matches and a
  50 KiB ceiling. Filenames-only returns each file once and can cap at 1,000 results and 20 seconds.
  Find and directory listing also limit entries and output. These bounds make it practical to search
  large trees and then read the relevant lines.
  [Dedicated search](integrations/pi/qwen-dedicated-search.mjs) ·
  [Search guide](docs/SEARCH_WRAPPERS.md)
- **Faster GNU-compatible shell search (extension, build and tests).** The managed Bash tool can use
  local `grep` and `find` functions backed by bundled grep2rg and find2fd source snapshots. Their
  qualified Rust engines specialize literal, regex and path searches, bound parallel work, and
  preserve GNU ordering and outcomes. The dispatchers fall back to GNU for unsupported combinations
  and can use a built C compatibility dispatcher for grep2rg. `GREP2RG_ACCELERATION=gnu` and
  `FIND2FD_ACCELERATION=off` select GNU explicitly. Explicit executable paths, child scripts and
  user shell input retain ordinary command resolution. The manifests record upstream revisions and
  hashes for the shipped bytes, including deterministic author-contact redaction.
  [Search engine behavior](docs/SEARCH_WRAPPERS.md) ·
  [Snapshot manifest](integrations/pi/search-wrappers/source-manifest.json)
- **Linux shell outcomes and background jobs (extension, Pi source).** Set `cwd`, independent wall
  and silent-output deadlines (120 and 60 seconds by default), or background mode. Either stream
  resets the idle deadline. The tool checks Bash syntax and diagnoses some masked final-pipeline
  failures while preserving intentional short consumers and explicit shell policy. It reports
  process exit, signal, timeout, or cancellation and cleans up child processes. Background jobs
  support status, wait, cancel and separate stdout/stderr byte offsets, with limits on job count and
  page size. Captures label stderr and remove overwritten progress frames and terminal controls.
  Native shell execution also carries structured exit and truncation metadata into the transcript.
  [Commands and jobs](docs/PI.md#run-shell-commands-on-linux) ·
  [Shell tool](integrations/pi/qwen-shell-command.mjs)
- **Remote Windows commands and file transfers (extension, integration).**
  `run_remote_windows_command` accepts a host or SSH alias and inline PowerShell or a script file.
  It can select Windows PowerShell or PowerShell 7, run headless or in a reusable session, run on
  the logged-in desktop, return a PNG screenshot, or manage background and daemon jobs with status,
  output, wait, cancel, list and prune. `copy_windows_file` uploads or downloads files or
  directories using SCP/SFTP. The tools report transport and script status, keep stdout and stderr
  distinct, reuse local SSH configuration, and archive long outputs. Pi owns the schemas, policy and
  display, and `pi-windows-tools` supplies the transport.
  [Windows tool extension](integrations/pi/qwen-windows-ssh.mjs) ·
  [Profile configuration](docs/PI.md#local-configuration)
- **Keep full results while sending less context (extension, Pi source).** Native reads cap text
  responses at 2,000 lines or 50 KiB, and shell display limits keep individual calls bounded.
  Managed oversized text results get an independent model-facing limit of 8 KiB by default. Pi
  archives the original available text first, then keeps the important status, errors and useful
  head or tail lines with a SHA-256 reference. Verified shell captures can supply more output than
  the on-screen preview. Mixed image results keep their images. If the archive fails, Pi reports
  that and returns a bounded tail. [Output condenser](integrations/pi/qwen-tool-output-condense.mjs)
- **Retrieve evidence by digest or by session entry (extension, integration).**
  `rehydrate_tool_result` reads a private archive by SHA-256 and returns small line ranges or
  literal matches with context. It checks ownership and integrity, bounds bytes and lines, and
  labels recovered text as untrusted data. Explicit rehydration caps results at 200 lines and 32
  KiB. Individual stores can retain Linux and Windows results across restarts, and an optional
  reader supports older tool-turn archives. The separate `pi_session_search` extension uses a
  derived SQLite index to find saved JSONL text, including compacted history, and checks bounded
  excerpts against the transcript. Together these preserve a way to inspect omitted details without
  reinserting the full result. [Result recovery](docs/TOOL_REHYDRATION.md)
- **Observed action receipts (extension, Pi source).** `/action-receipts` reports attempts and
  actual outcomes of file changes and commands. A finished call in a still-running batch can already
  have a receipt. If Pi reopens an attempt whose outcome was never observed, it reports unknown.
  This gives the next turn evidence to inspect before retrying a side effect.
  [Action receipts](integrations/pi/qwen-action-receipts.mjs)

### Web, archive, media, and operating profiles

The following tools come from companion extensions or services. The selected launcher and installed
profile determine which are available.

| Tool | Supplied by | Benefit |
| --- | --- | --- |
| `google_ai_search` | Desktop web tools or Opsec web service | Google AI Mode synthesis, sources and follow-ups in the search conversation. |
| `web_search` | Desktop web tools or Opsec web service | Ranked web, news or image results, with supported filters and optional bounded source excerpts. |
| `scholarly_search` | Desktop web tools or Opsec web service | Find papers and books across supported scholarly indexes, with identifier lookup and access links. |
| `fetch_webpage` | Desktop web tools or Opsec web service | Read public HTML, JSON, tables, text, and extractable PDFs, with reuse of eligible page snapshots and archive captures. |
| `extract_webpage_snippets` | Desktop web tools or Opsec web service | Return relevant text and metadata around query terms from a URL or snapshot, including searchable PDF text. |
| `render_webpage` | Desktop web tools or Opsec web service | Read a public page that requires JavaScript and reuse a page snapshot for later queries. |
| `lookup_web_archive` | Desktop web tools or Opsec web service | Find dated Wayback captures of a public URL. |
| `archive_search` | Optional desktop private-archive extension | Search, filter, count, page, or look up evidence in configured private indexed archives. |
| `youtube_transcript` | Optional desktop YouTube extension | Fetch an existing public caption track as text or timestamped WebVTT, with a language selector and the chosen track’s automatic or manual label. |
| `youtube_video_info` | Optional desktop YouTube extension | Retrieve oEmbed title, channel, thumbnail and optional full metadata independently of captions. |

- **PDF support is part of web retrieval (integration).** The web tooling uses Poppler to extract
  searchable pages with page numbers and ranges. The tool registry presents PDF text through fetch
  and snippets. Image-only pages can require OCR elsewhere. The web extension owns PDF parsing, and
  the usual resource loader handles any separately installed skills.
- **Shared Pi code, different external providers (profile, integration).** The ordinary desktop
  launcher loads [optional desktop tools](#optional-desktop-tools) directly from
  their checkouts. A pinned desktop release
  follows its sealed extension list. The Opsec wrapper selects the guest tools independently
  of the desktop checkouts. Use `/tools` for the active registry in a specific chat.
  [Shared defaults](integrations/pi/settings-radiance.json) ·
  [Profile manifest](integrations/pi/client-manifest.json)
- **Operating prompts and user discovery (profile, extension, integration).** Desktop and Opsec
  profiles supply their own operating guidance for paths, commands, file and remote Windows tools,
  archive use, sources, and choice of web tools. Managed launchers select an explicit extension set
  with `--no-extensions` and use `--no-context-files` with an appended system prompt. When configured, the
  desktop launcher selects the absolute `operatingPrompt` path from
  `~/.config/qwen-r9700/pi-radiance/client.json` in place of the bundled default.
  Skill discovery follows the selected resource settings. Local instructions and recovery rules live
  outside source control.
  The Opsec wrapper owns its prompt in the Opsec repository under
  `vm/guest/prompts/qwen-radiance-opsec-operating-prompt.md`. Run `/restart` to load edits.
  [Desktop prompt](integrations/pi/prompts/qwen-radiance-desktop-operating-prompt.md) ·
  [Local config](docs/PI.md#local-configuration)

### Terminal rendering, navigation, and responsiveness

- **Native scrollback by default (Pi source, integration).** Pi starts in regular terminal mode and
  streams into terminal scrollback. Fullscreen mode keeps its own scrollable document, and direct
  native Termux Mosh sessions without a multiplexer default to Pi-managed fullscreen when no mode
  was selected. The document includes the editor and footer, keeps the reading position during
  output, terminal resize and mobile keyboard changes, and uses five lines per wheel event with
  automatic wheel sizing in that mode. Compatible Mosh builds can recall a regular-mode viewport and
  track reading anchors. Mouse tracking for mobile and multiplexers preserves clicks and drags with
  fewer motion events.
  [Renderer selection](packages/coding-agent/src/modes/interactive/tui-renderer.ts) ·
  [Fullscreen rendering](packages/tui/src/tui-alt-screen.ts)
- **Browse before the checkpoint (Pi source).** `/history` pages through the selected branch’s
  entire saved transcript, including messages before compaction. Arrow keys, Page Up/Down, Home/End,
  Ctrl+O and Escape let a reader move, expand tool results and return to the editor.
  `PI_TRANSCRIPT_HISTORY_LIMITED=1` can open a large regular-mode chat at its recent transcript with
  an **Earlier transcript · /history** marker. Excluded context blocks are marked and revert to
  their original appearance when restored.
  [Interactive mode](packages/coding-agent/src/modes/interactive/interactive-mode.ts) ·
  [Client guide](docs/PI.md#session-controls)
- **Input survives rendering and cancellation (Pi source).** Pi buffers early input, prioritizes
  editor-only keystrokes while output is being rendered, preserves unsent and queued text through
  compaction, and distinguishes intentional editor clears from asynchronous redraws. Pre-send Escape
  can restore the cancelled submission when the editor is empty. Terminal output drains before
  suspension, external editor handoff, or exit, with status feedback if it stalls. These changes
  help on slow and remote PTYs.
  [Interactive input](packages/coding-agent/src/modes/interactive/interactive-mode.ts) ·
  [Terminal transport](packages/tui/src/terminal.ts)
- **Distinct chat sections and stable spacing (Pi source).** Reasoning, commentary, answer, user
  message, tool call, result, and compaction have their own styles and boundaries. Receipts use
  their card’s background. A batch footer follows the last result, with a gap between it and the
  result receipt. Pending, success and failed calls use coordinated call and result backgrounds.
  A [shared spacing policy](packages/coding-agent/src/modes/interactive/transcript-layout.ts)
  leaves one plain row after turn totals, stops and failures, and around standalone notices.
  Adjacent message and tool cards keep their coloured padding. Hidden blocks take no space.
  Desktop and Opsec run the same checks for every pair of block types before installation.
- **Inspect an action as the model writes it (Pi source).** Edit, write, and shell inputs stream
  into their cards before execution. With Qwen4, arrays and nested objects also appear progressively
  across tools, including task-plan steps. Only final arguments reach execution and history.
  Write cards reuse unchanged syntax-highlighted rows and show
  the proposed code. Edit cards show Before and After previews and then the completed diff with
  stable line numbers, indentation, wrapping and colors. Small edits can retain intraline
  highlights, and rewritten lines use whole-line colors. Completed edit padding paints in the result
  background. The result receipt supplies a single duration line and live tools keep their timers.
  Ctrl+O expands output.
  [Tool card](packages/coding-agent/src/modes/interactive/components/tool-execution.ts) ·
  [Diff](packages/coding-agent/src/modes/interactive/components/diff.ts)
- **Fix finished tool cards already in scrollback (Pi source, integration).** With a tmux server
  that supports `repaint-pane-history`, Pi can update verified archived rows when a long edit
  finishes or its timing arrives. It can preserve the current viewport, reading position and
  selection, including copy mode. The renderer redraws when the archived geometry or text differs
  from the expected rows. This fixes a card that would otherwise stay partly pending until resize.
  [tmux support](packages/tui/src/tmux-history.ts) ·
  [Scrollback updates](packages/tui/src/pi-streaming-screen.mts)
- **Less work for repeated and growing renders (Pi source).** Incremental Markdown retains completed
  blocks of long answers, reasoning and commentary and updates affected spans when tables, fences or
  Mermaid diagrams change. Wrap, text, code, box and layout caches reuse stable rows by width and
  style. ANSI wrapping and syntax highlighting preserve styling while avoiding reparsing unchanged
  content. Terminal row diffs, output pacing and deferred render work limit slow PTY writes. User,
  skill, custom, Bash, Codemode and tool components share updated rendering and footer behavior.
  This reduces flicker and keeps editing responsive in large transcripts.
  [Streaming Markdown](packages/tui/src/components/pi-streaming-markdown.mts) ·
  [Terminal wrapping and layout](packages/tui/src/)

### Progress, timing, and resource telemetry

- **See which phase is taking time (extension, Pi source).** Managed progress distinguishes loading,
  admission and priority waits, cache lookup, disk reading and verification, restore to GPU,
  prefill, generation, active tools and compaction. It can show uncached and reused tokens, prefill
  and generation rates, recent and average tokens per second, time to first data, latest decoding
  round and rolling speculative acceptance where the backend reports them. Stage changes update the
  active status without leaving stale spinners or pinned rows behind.
  Streamed telemetry can include the last verification round in milliseconds and the fraction
  of draft tokens accepted over three seconds. Unreported counters remain unavailable.
  [Stream progress](integrations/pi/qwen-progress.mjs) ·
  [Qwen4 progress](integrations/pi/qwen4-telemetry.mjs)
- **Read timings where they happened (Pi source, extension).** A user or skill message can show its
  own measured prefill. `Tool Call` reports generation of arguments, `Tool Result` shows execution
  and its measured prefill when processed, and `Tool Batch` counts shared work once. When steering
  is submitted with a tool continuation and the worker supplies a validated breakdown, Pi keeps
  separate user and tool token counts and attaches the shared prefill duration once. Timings are
  tied to the actual producing turn, survive reopen and can land after a card was rendered.
  Compaction shows its own stages, input and output counts, elapsed time and expandable checkpoint.
  The [installed SDK tests](tests/test_transport_diagnostics_sdk.mjs) replay synthetic turns for
  each managed chat profile, checking live cards, saved counts and streamed generation statistics.
  [Tool and prefill receipts](integrations/pi/qwen-response-receipts.mjs) ·
  [Tool result cards](packages/coding-agent/src/modes/interactive/components/tool-execution.ts)
- **Correct turn totals and stop time (Pi source, extension).** Reasoning, commentary and answer can
  show block duration and token count. `Total` and `Stopped` record the observed UTC completion or
  accepted-stop time. They break down generation, prefill, tools and overhead, with restore,
  preemption or compaction where measured. The attributed token total is scoped to newly submitted
  messages and tool results. Prefill duration covers the entire request, including any recomputed
  history. Overlapping tools count once, estimates are marked, and missing measurements can stay
  absent. [Response metrics](integrations/pi/qwen-response-metrics.mjs)
- **Diagnose the full tool cycle (extension, Pi source).** `/qwen-timing` exposes bounded request
  assembly, transport and first output, model-reported timings, tool validation, execution, archive
  and persistence, continuation, and stop cleanup. The recorder correlates phases and request
  identity through content-free fingerprints, with a bounded private diagnostic log when enabled. It
  makes it possible to distinguish server time from client overhead and locate slow or unobserved
  parts of a turn. [Cycle timing](integrations/pi/qwen-tool-cycle-timing.mjs) ·
  [Recorder](integrations/pi/qwen-tool-cycle-recorder.mjs)
- **Context and usage at a glance (Pi source, extension).** The wrapping footer shows cached input
  `c`, uncached input including cache writes `u`, output `o`, the context limit and usage
  percentage, model and thinking settings, and `auto (n)` when auto-compaction is enabled. The count
  covers saved manual and automatic checkpoints across the session, including other branches. It
  reuses saved branch usage between renders and scopes live request and summary counts to the active
  session and model. Large context gets warning colors above 75% and 90%.
  [Footer](packages/coding-agent/src/modes/interactive/components/footer.ts)
- **Measured cache coverage and prospective reuse (extension, Pi source, integration).** The footer
  distinguishes VRAM, RAM, verified Disk and Cold coverage when the worker supplies it. Disk
  coverage can overlap memory coverage. The idle prefix preview projects the selected session with
  actual context filters, tool ordering, model and thinking settings, and a fixed probe suffix
  without including the unsent draft. Supported workers report real reusable tokens, prefetch
  snapshots, or prewarm tool grammar. During a live Qwen4 request the footer can retain the previous
  valid reading with a **last measured** label until a new observation arrives. Idle previews can
  report offline, recovering or unsupported. A retained result shows the age of the last successful
  preview. Unknown stays distinct
  from confirmed cold context. [Cache status](integrations/pi/qwen-cache-preview-status.mjs) ·
  [Preview projection](integrations/pi/qwen-cache-reuse-preview.mjs) ·
  [Residency](integrations/pi/qwen-cache-residency.mjs)
- **GPU sensors and low-cost publication (extension, integration).** The managed footer reads AMD
  junction and edge temperature, fan percentage, and used/total VRAM in GiB from shared samples four
  times per second. It chooses the latest valid standalone or combined sample, handles stale data,
  and avoids republishing identical status. Fast status changes can update on their own cadence. The
  readout omits GPU load percentage. [GPU footer](integrations/pi/qwen-gpu-temperature.mjs)

### Build identity, upgrades, and deployment

- **Required model checks (installer and tests).** The [chat verification suite](scripts/verify-chat-compatibility.mjs)
  replays synthetic requests on both desktop and restricted relay transports. It runs against
  the staged extensions and installed SDK before the desktop profile changes or an Opsec
  archive is written. It verifies block and prefill counts, generation statistics, cache
  display, backend status, switching, priorities, checkpoints, restart and resume.
  Every provider receives repeated token counts during reasoning and answer generation.
  Only the spinner reports the active block. Pi prints a block summary when the next
  block starts or the message ends, and saves the final counts for replay.
  A missing, skipped or failed required case blocks publication. The desktop reuses the
  result while the profile, SDK receipt, verifier and test files are unchanged. An SDK-free staging export is checked
  when its SDK is installed. To repeat the checks, set `QWEN_TEST_PI_ROOT` to the installed
  `node_modules/@earendil-works` directory and run `node scripts/verify-chat-compatibility.mjs`.
  These offline checks exercise the client and its protocol assumptions. Qualify new engine
  builds separately on hardware to confirm the counters they actually emit.

- **Installed code you can identify (Pi source, extension, build and tests).** The startup header and
  `pi --fork-version` show `UPSTREAM-forkREBASES.HISTORY_REWRITES.COMMITS-BUILD`. `--version` and the SDK package
  version stay compatible with the pinned upstream release. `FORK-BASE` and `FORK-HISTORY.json`
  record the port boundary and reconstruction history, and the build reserves a per-source build
  number. The install receipt and the running process record carry the same build label.
- **Running versus installed build (extension, integration).** Pi fingerprints the loaded entry
  point, compiled packages, selected extension roots and their literal local imports, and launch
  profile. It publishes a private PID-and-start-time receipt with independent SDK and extension
  fingerprints. The title expands the working directory and marks Pi with a low line for
  extension or launch-profile changes, or a strike for SDK changes. Patched Breeze renders
  those markers yellow and red. Managed desktop sessions watch the same private
  `client.json` as `/restart` and compare the selected SDK and desktop profile with
  the code loaded at startup. Explicit staging and pinned profiles keep their own
  launch targets. An unreadable selection preserves the last warning and reports
  unknown in the receipt. Use `/restart` to pick up the selected installation and prompt.
  `/reload` alone cannot replace the running SDK.
  Application Launcher and compatible terminal windows can use the receipt to show
  current, restart required, installation update required, or unknown. Package metadata alone cannot
  identify code already loaded in a running process.
  [Build monitor](integrations/pi/qwen-running-build.mjs) ·
  [Title integration](integrations/pi/qwen-running-build-title.mjs)
- **Restart in the same chat and pane (extension, integration).** `/restart` asks a managed launcher
  to select the current installed build and reopen the exact session and branch with its selected
  model, auth provider, and unsent editor text. `/restart <draft>` carries extra text. An unconsumed
  draft can be saved in a private recovery file. The restart path requires an idle chat.
  On desktop, every `/restart` replaces the Python supervisor and Pi in the same tmux pane.
  The supervisor releases its connections, tries to reclaim its local port and reads the
  selected installation again. Its PID survives the restart because it uses `exec`.
  The shared inference service and the loaded GPU model keep running.
- **Detach one tmux viewer (extension, integration).** In a compatible shared pane, `/quit`
  and `/exit` detach only the viewer that submitted the command. Even an active turn
  continues for other viewers. Pi validates the pane token and viewer identity so a paste
  or unrelated client cannot trigger a detach. Outside that integration the usual commands
  shut down Pi. The registered Ctrl+Shift+C action interrupts an active turn, clears an idle
  draft or detaches the submitting viewer when the editor is empty. [Viewer keys](integrations/pi/qwen-viewer-keys.mjs) · [Tests](tests/test_viewer_keys.mjs)
- **External restart with a verified handoff (extension, integration).** A managed session with a
  supported launch profile exposes a private `request.json.sock`. A caller such as Application
  Launcher can authenticate the peer and match the PID, start ticks, session, and supervisor
  fingerprint before requesting a restart. Pi checks for active or queued work, writes the same
  draft handoff, replies, and shuts down in order. It gives a launcher a way to restart Pi without
  typing into the terminal. [Restart command](integrations/pi/qwen-client-commands.mjs) ·
  [Supervisor handoff](scripts/pi_client_restart.py)
- **Source-built SDK with pinned inputs (build and tests).** A fresh stage installs the locked
  runtime and build dependencies with install scripts disabled. It seeds the released provider
  catalog from the locked package and compiles the editable workspaces offline. Eight workspace
  outputs replace the pinned SDK’s corresponding distribution files. The bundle provides separate
  CLI, main, SDK and RPC entry points, and the AI package ships the transport and prefix helpers
  while excluding their Node-only implementations from browser builds. Build and installation
  manifests verify inputs and outputs, detect changes during the build, and let the installer reuse
  a matching runtime. [Source builder](scripts/pi-build-from-source) ·
  [Installed build verifier](scripts/pi-build-manifest)
- **One client inventory for desktop and Opsec (profile, build and tests, integration).** The
  manifest pins the SDK version, commit, integrity, package inventory and entry point, and selects
  the shared extensions, desktop prompt and resources. Packaging follows each selected
  module’s literal local imports and can resolve the companion Windows SSH transport and license.
  Both launchers use the same model identifiers and shared extension order, including model
  switching. The portable export lets a wrapper supply its own prompt, connection and tools.
  The [connection profile](integrations/pi/backend-connection.mjs) selects direct worker control
  or chat selection through a local relay. The relay enforces its own permissions.
  [Profile tests](tests/test_chat_profiles.mjs) · [Client manifest](integrations/pi/client-manifest.json) ·
  [Packager inventory](scripts/pi-client-inventory)
- **Fast CLI entry and clean exit (Pi source).** Simple version queries avoid loading the full CLI,
  and the CLI loads print, RPC, or interactive mode when that mode is needed. The interactive
  shutdown waits for pending terminal output and reports failure if it cannot drain. This improves
  startup and gives callers a reliable exit status when the last screen cannot be written.
  [CLI entry](packages/coding-agent/src/cli.ts) · [Main entry](packages/coding-agent/src/main.ts)

### Compatibility, experiments, and verification

- **Compatibility with older patched installations (build and tests).** The `patch-pi-*` entry
  points and Python patch helpers remain for older installed SDKs and port checks. Their scope
  includes startup, project history, the footer, streaming rendering and usage, tool-call integrity,
  internal retry, and pre-continuation compaction, along with the matching provider, edit,
  shell-result, journal and terminal-output adjustments. The v1.8 source release compiles these
  production behaviors into Pi and lists an empty install-time patch set.
  [Patch and build scripts](scripts/)
- **Continuation replay and controlled compaction experiments (build and tests, optional
  extensions).** The paired replay runs a checkpoint, reopens its branch, grades the next turn
  against independent artifact and tool-attempt checks, and compares full history, baseline,
  prompt-only and source-linked modes. It covers earlier constraints, corrected instructions,
  one-shot actions, exact archived output, repeated compaction, and per-arm usage. Optional lab
  modules capture a scrubbed successor request shape, inhibit tool calls for a summary experiment,
  record its token stream, apply a hash-bound transactional checkpoint and test consuming its
  handoff, and exercise a supervised fixed-slot resume. These let maintainers measure what survives
  compaction and what changes the next request. [Replay](docs/COMPACTION_REPLAY.md) ·
  [Lab extensions](integrations/pi/)
- **Model-output and performance experiments (optional extensions).** Standalone structured-outcome
  and JSON-outcome protocols, the separate repetition and tool-call integrity adapters, a
  250k-context qualification, latency logging and a deterministic soak probe let maintainers
  exercise specific backend contracts. The tool-archive v1 compatibility adapter can replay older
  archive fixtures. These opt-in files are outside the default desktop and Opsec inventories.
  [Extension inventory](integrations/pi/client-manifest.json) · [Verification fixtures](tests/)
- **Verification of both source and installed behavior (build and tests).** The offline suite checks
  the installed build, exercises the client against disposable state, and covers backend lifecycle,
  SDK hooks, file and shell tools, tool receipts, context and plan projection, replay, cache
  metrics, Windows transport, recovery, terminal and tmux rendering, and the restart handoff. Source
  workspace regressions cover the agent loop, provider, CLI, session manager, and TUI. Fixtures use
  synthetic requests, loopback servers, disposable sessions, and a virtual terminal or real PTY
  where needed. [Verification runner](scripts/verify-pi-client) · [Fork tests](tests/)
- **A standalone fork checkout (build and tests).** The port removed selected upstream contributor
  gates, issue templates, CI, binary publishing, model-catalog publishing, dependency-audit
  automation, the tracked pre-commit hook, and repository-only Pi prompt, skill, extension and
  package-manager examples. Local release checks are part of the client maintenance workflow. Ignore
  rules keep machine-local prompts and recovery config, `.pi` state, sessions, generated binaries,
  caches, SQLite data, dependency trees and port runtimes out of commits. The inherited workspaces
  keep the MIT license. Original Coherence client additions carry their own Apache 2.0 notice.
  [Maintainer instructions](AGENTS.md) · [MIT license](LICENSE) · [Client notice](LICENSE.client)

## Layout

| Path | Contents |
| --- | --- |
| `packages/coding-agent/src/` | CLI, session and compaction logic, tools, and interactive components |
| `packages/agent/`, `packages/ai/`, `packages/tui/` | Tool execution and streaming, provider transport, and terminal rendering |
| `integrations/pi/client-manifest.json` | SDK pin, extension order, desktop fallback prompt and release resources |
| `integrations/pi/managed-chats.json` | Bundled chat workers, release identities and model presets |
| `integrations/pi/backend-lifecycle.json` | Pinned Radiance deployments and service configuration |
| `integrations/pi/` | Shared extensions, provider helpers, settings and opt-in experiments |
| `launchers/radiance/` | Desktop profile installer, session supervision, aimgr controls and launcher tests |
| `integrations/pi/search-wrappers/` | Pinned grep2rg and find2fd runtime sources |
| `scripts/` | Source build, manifest checks, deployment inventory, session history, replay, and verification |
| `tools/sync_search_wrappers.py` | Refresh or check wrapper sources and provenance |
| `tests/` | Offline client and installed-SDK integration tests |

## Develop and package

Build and verify a disposable runtime after editing Pi source or the shared client.

```sh
stage=$(mktemp -d)
scripts/pi-build-from-source --stage "$stage"
scripts/pi-build-manifest --source --apply --runtime "$stage" --patch-root "$PWD"
export QWEN_TEST_PI_ROOT="$stage/node_modules/@earendil-works"
scripts/verify-pi-client
node scripts/verify-chat-compatibility.mjs "$PWD" "$QWEN_TEST_PI_ROOT"
```

Use `python3 scripts/fork_version.py source` to inspect the source identity. The `rebase` and
`history` subcommands record completed maintenance events. The per-build suffix is assigned when the
source runtime is built.

The [Radiance launcher](launchers/radiance/README.md) builds the desktop runtime directly
from this repository. Local builds and simulated verification work without a backend checkout
or a running GPU worker.

```sh
launchers/radiance/scripts/install-pi-coding-agent
launchers/radiance/scripts/pi-remote-qwen-radiance --dry-run
scripts/pi-client-inventory --profile desktop
scripts/pi-client-inventory --profile portable
```

The inventory lists the Pi files for each profile. Use `--sources` to see the source paths.
The desktop profile includes the fallback operating prompt. The portable inventory
leaves prompt selection to its wrapper. Neither inventory exports private chat history.
For a staged desktop release, pass its directory as the first argument to the chat
verifier in place of `"$PWD"`. The verifier reads that release's catalogue and lifecycle
profile. The [promotion test](launchers/radiance/tests/test_chat_release.py) registers
a synthetic future worker and checks that a broken replacement leaves the last
verified release selected.

### Checking differences between chat models

The [cross-model tests](tests/test_chat_parity.mjs) replay the same measurements against
every registered chat with a controlled clock. They strip the model label from the
spinner and compare the remaining text to fixed expectations. They also compare the
terminal rows, including colours, at 39, 80 and 160 columns before and after saving.
Changing when token counts arrive must never add an extra Answer line. A stopped or
failed answer keeps its total without marking the interrupted block complete.

| Desktop chat | Progress measurements | Cache evidence | Scheduling |
| --- | --- | --- | --- |
| Qwen3.8 | Scheduler phases | Legacy chat cache | Radiance lease |
| Qwen4 | Native request statistics | Native prefix preview | Native lease |
| Glimmer and other streaming registrations | Stream events | Measured prompt usage and supported snapshot data | Request queue |

The restricted relay uses the streaming adapter for Qwen3.8. Its direct desktop
integration also has a separate checkpoint implementation. Qwen4 and streaming
registrations share structured checkpoint progress and cache formatting. A known
miss displays zero disk reuse. A cache hit alone leaves the disk contribution unknown
unless the engine has no disk tier.

When adding an adapter, review its capability mapping and supply the corresponding
events to the replay. The release check rejects unreviewed capability keys.
An engine without a speculative decoder cannot report acceptance. Compare the
behaviour for the same measurements and qualify the live engine separately for
measurement accuracy, timing and availability.

### Optional desktop tools

The desktop launcher looks for six independent checkouts in `~/Dev`. Set
`PI_TOOLS_ROOT` to an absolute directory to keep them elsewhere. Pi starts
with any subset of these checkouts, including none.

| Checkout | Adds |
| --- | --- |
| `pi-web-tools` | Web search and page retrieval |
| `pi-session-search` | Search across Pi conversations |
| `pi-archive-search` | Search local archive indexes |
| `pi-youtube-tools` | YouTube transcripts and video information |
| `pi-formal-english-audit` | Formal English checks |
| [pi-windows-tools](https://github.com/Terrydaktal/pi-windows-tools) | `run_remote_windows_command` and `copy_windows_file` |

Run `/restart` after adding, updating or removing a checkout. Check `/tools` to see
what loaded. A pinned launch keeps its recorded extension list. The Opsec bundle
includes a copy of the Windows transport and its licence when available so the
guest can run without access to the desktop checkouts.

Existing overrides for individual tools take precedence over `PI_TOOLS_ROOT`.
These include `PI_WINDOWS_SSH_TOOLS_ROOT`, `QWEN_PI_SEARCH_TOOLS_ROOT`,
`QWEN_PI_SEARCHTOOL_EXTENSION` and `QWEN_PI_SESSION_SEARCH_EXTENSION`.
An explicitly selected extension must exist.

## How Pi talks to a model

Upstream Pi v1.8.0 selects a provider adapter from the model configuration.
The bundled managed profiles use `openai-completions`. The catalogue and
[adapter registry](integrations/pi/pi-backends.mjs) describe each worker’s
capabilities. Several models can use the same adapter.

| Bundled model | Context tokens | Inference software | Desktop cache and progress source |
| --- | ---: | --- | --- |
| Qwen3.8 27B | 327,952 | Radiance with vLLM | Direct snapshot protocol and scheduler phases |
| Qwen4 35B A3B | 1,048,576 | Radiance | Native prefix preview and worker statistics |
| Muse Glimmer 1.5 30B Abliterated | 786,432 | llama.cpp | Streamed usage, active GPU KV and persistent per-chat disk snapshots |

These are the bundled defaults. The installed catalogue can supply other models and
limits. `/backend` groups loaded models by the device running them. When another model
occupies the GPU, Pi shows its engine details and memory usage. **Engine** names the
customised package, such as `qwen3.8-r9700`. **Upstream engine** identifies the
underlying software, such as Radiance 1.0.16 (vLLM 0.28.0). **Adapter** names
the protocol implementation aimgr uses to communicate with it, such as `radiance-vllm`.

| Operation | Upstream Pi | Managed profiles |
|---|---|---|
| Send messages and receive streamed text and tool calls | The chosen provider's API, such as OpenAI Chat Completions, OpenAI Responses or Anthropic Messages | OpenAI Chat Completions via `POST /v1/chat/completions` on aimgr |
| Execute a tool | Pi dispatches a registered local tool or extension | Same dispatch, with the fork's additional tools |
| Summarise context | Pi asks its selected model for a summary | The fork projects context, supplies Resume instructions and selects a cache path by capability |
| Check the server and preview a cache | Provider-specific support | aimgr routes under `/v1/chat/` for health, tokenisation, scheduling and cache operations |
| Inspect GPU scheduling across workloads | Provider-specific support | Read-only `GET /v1/manager/scheduling` for queues, waits and handover state |
| Display GPU and worker activity | No built-in aimgr feed | `/v1/manager/telemetry` and `/v1/manager/telemetry?stream=true&include=hardware,cache` |
| Switch models | Select another configured provider or model | `/model` changes the selection. `/load` requests the GPU handover through aimgr or the restricted Opsec relay. |

The normal desktop route is Pi → `127.0.0.1:18000` → SSH → the AI host's
`127.0.0.1:18000` → aimgr → the selected worker. The endpoint mapping for earlier direct
worker connections is in [qwen-api.mjs](integrations/pi/qwen-api.mjs).
The [desktop chat loader](integrations/pi/backend-connection.mjs) uses
`POST /v1/manager/workers/<worker>/load` for generic workers. The portable
chat-only profile uses the relay's `POST /v1/chat/select` with the selected
model ID. Its restricted connection does not grant general manager access.

See the [client guide](docs/PI.md), [filesystem search guide](docs/SEARCH_WRAPPERS.md),
[task plan guide](docs/PLAN_MODE.md), and [tool-result recovery guide](docs/TOOL_REHYDRATION.md).

## Compare with upstream

The fork changes **578 paths** from [FORK-BASE](FORK-BASE), including 431 additions,
120 modifications and 27 removals. [Compare with upstream on GitHub](https://github.com/Terrydaktal/pi-client/compare/867444aa64f64a5dd69efe74a620530fa5fd37ea...main)
or inspect the complete list locally.

```sh
git diff --stat "$(cat FORK-BASE)" HEAD
git diff --name-status --no-renames "$(cat FORK-BASE)" HEAD
```

<details>
<summary>Changed paths by directory</summary>

Filenames are relative to the directory above each group.

**Repository root**

- **Added** `FORK-BASE`, `FORK-HISTORY.json`, `FORK-VERSION`, `LICENSE.client`
- **Modified** `.gitignore`, `AGENTS.md`, `README.md`

**`.github/`**

- **Removed** `APPROVED_CONTRIBUTORS`

**`.github/ISSUE_TEMPLATE/`**

- **Removed** `bug.yml`, `config.yml`, `contribution.yml`, `package-report.yml`

**`.github/workflows/`**

- **Added** `radiance.yml`
- **Removed** `approve-contributor.yml`, `build-binaries.yml`, `ci.yml`, `issue-analysis.yml`,
  `issue-gate.yml`, `issue-triage-labels.yml`, `npm-audit.yml`, `pr-gate.yml`,
  `publish-model-catalog.yml`

**`.husky/`**

- **Removed** `pre-commit`

**`.pi/extensions/`**

- **Removed** `import-repro.ts`, `prompt-url-widget.ts`, `redraws.ts`, `tps.ts`

**`.pi/git/`**

- **Removed** `.gitignore`

**`.pi/npm/`**

- **Removed** `.gitignore`

**`.pi/prompts/`**

- **Removed** `cl.md`, `is.md`, `pr.md`, `sa.md`, `wr.md`

**`.pi/skills/`**

- **Removed** `add-llm-provider.md`

**`docs/`**

- **Added** `COMPACTION_REPLAY.md`, `PI.md`, `PLAN_MODE.md`, `SEARCH_WRAPPERS.md`, `TOOL_REHYDRATION.md`

**`integrations/pi/`**

- **Added** `aimgr-models.mjs`, `aimgr-status.mjs`, `backend-connection.mjs`, `backend-lifecycle.json`,
  `chat-cache-footer.mjs`, `client-manifest.json`, `managed-chats.json`, `package-lock.json`,
  `package.json`, `pi-backends.mjs`, `pi-builtin-tool-descriptions.ts`, `provenance.json`,
  `qwen-250k-qualification.mjs`, `qwen-action-receipts.mjs`, `qwen-api.mjs`, `qwen-backend-status.mjs`,
  `qwen-build-process-record.mjs`, `qwen-cache-preview-status.mjs`, `qwen-cache-residency.mjs`,
  `qwen-cache-reuse-preview.mjs`, `qwen-client-commands.mjs`, `qwen-compaction-files.mjs`,
  `qwen-compaction-handoff.mjs`, `qwen-compaction-memory.mjs`, `qwen-compaction-records.mjs`,
  `qwen-compaction-restoration.mjs`, `qwen-compaction-successor-payload-export.mjs`,
  `qwen-compaction-tasks.mjs`, `qwen-compaction-workspace.mjs`, `qwen-context-policy.mjs`,
  `qwen-context.mjs`, `qwen-dedicated-search.mjs`, `qwen-directory-listing.mjs`,
  `qwen-file-mutation.mjs`, `qwen-files-only-search.mjs`, `qwen-fixed-slot-resume.mjs`,
  `qwen-gpu-temperature.mjs`, `qwen-json-outcome-router.mjs`, `qwen-latency-audit.mjs`,
  `qwen-model-switch.mjs`, `qwen-native-health.mjs`, `qwen-native-telemetry.mjs`,
  `qwen-prefix-lineage.mjs`, `qwen-progress.mjs`, `qwen-radiance-backend.mjs`,
  `qwen-radiance-bridge.mjs`, `qwen-radiance-cache.mjs`, `qwen-radiance-compaction-progress.mjs`,
  `qwen-radiance-compaction.mjs`, `qwen-radiance-compaction.ts`, `qwen-radiance-connection.mjs`,
  `qwen-radiance-errors.mjs`, `qwen-radiance-identity.mjs`, `qwen-radiance-priority.mjs`,
  `qwen-radiance-scheduler-telemetry.mjs`, `qwen-radiance-thinking.mjs`, `qwen-recovery.example.json`,
  `qwen-repetition-guard.mjs`, `qwen-response-metrics.mjs`, `qwen-response-receipts.mjs`,
  `qwen-running-build-title.mjs`, `qwen-running-build-title.ts`, `qwen-running-build.mjs`,
  `qwen-searchtool-recovery.mjs`, `qwen-searchtool-toolarchive-v1-compat.mjs`,
  `qwen-semantic-summary-no-tools.mjs`, `qwen-semantic-summary-token-journal.mjs`,
  `qwen-shell-command.mjs`, `qwen-shell-jobs.mjs`, `qwen-shell-output.mjs`, `qwen-shell-policy.mjs`,
  `qwen-shell-process.mjs`, `qwen-shell-search-wrappers.mjs`, `qwen-soak-probe.mjs`,
  `qwen-stock-compaction.mjs`, `qwen-structured-outcome.mjs`, `qwen-task-plan.mjs`, `qwen-task-plan.ts`,
  `qwen-tool-call-integrity.mjs`, `qwen-tool-cycle-recorder.mjs`, `qwen-tool-cycle-timing.mjs`,
  `qwen-tool-names.mjs`, `qwen-tool-names.ts`, `qwen-tool-output-condense.mjs`,
  `qwen-tool-turn-rehydrate.mjs`, `qwen-tools.mjs`, `qwen-transactional-compaction-handoff.mjs`,
  `qwen-transactional-compaction.mjs`, `qwen-transport-diagnostics.mjs`, `qwen-viewer-keys.mjs`,
  `qwen-windows-ssh-policy.mjs`, `qwen-windows-ssh-source.mjs`, `qwen-windows-ssh.mjs`,
  `qwen-windows-ssh.ts`, `qwen4-cache-preview.mjs`, `qwen4-telemetry.mjs`, `qwen4-telemetry.ts`,
  `settings-radiance.json`

**`integrations/pi/prompts/`**

- **Added** `codex-compact-prompt.md`, `qwen-loss-sensitive-compact-prompt.md`,
  `qwen-radiance-desktop-operating-prompt.md`, `qwen-searchtool-recovery.md`

**`integrations/pi/search-wrappers/`**

- **Added** `source-manifest.json`

**`integrations/pi/search-wrappers/find2fd/`**

- **Added** `APP-VERSION`, `LICENSE`, `NOTICE`, `package.json`

**`integrations/pi/search-wrappers/find2fd/bin/`**

- **Added** `find2fd`, `find2fd-shell-prefix.mjs`, `find2fd.mjs`

**`integrations/pi/search-wrappers/find2fd/build-support/`**

- **Added** `README.md`, `app_version.py`, `app_version.rs`, `app_version_runtime.rs`

**`integrations/pi/search-wrappers/find2fd/rust/`**

- **Added** `Cargo.lock`, `Cargo.toml`, `build.rs`

**`integrations/pi/search-wrappers/find2fd/rust/src/`**

- **Added** `main.rs`, `tests.rs`

**`integrations/pi/search-wrappers/find2fd/src/`**

- **Added** `find-auto.sh`, `find-descriptors.mjs`, `find-evaluate.mjs`, `find-incremental.mjs`,
  `find-options.mjs`, `find-order.mjs`, `find-runtime.mjs`, `find-wrapper.mjs`

**`integrations/pi/search-wrappers/find2fd/tools/`**

- **Added** `build-rust.mjs`

**`integrations/pi/search-wrappers/grep2rg/`**

- **Added** `APP-VERSION`, `LICENSE`, `NOTICE`, `package.json`

**`integrations/pi/search-wrappers/grep2rg/bin/`**

- **Added** `grep2rg`, `grep2rg-shell-prefix.mjs`, `grep2rg.mjs`

**`integrations/pi/search-wrappers/grep2rg/build-support/`**

- **Added** `README.md`, `app_version.py`, `app_version.rs`, `app_version_runtime.rs`

**`integrations/pi/search-wrappers/grep2rg/native/`**

- **Added** `grep2rg.c`

**`integrations/pi/search-wrappers/grep2rg/rust/`**

- **Added** `Cargo.lock`, `Cargo.toml`, `build.rs`

**`integrations/pi/search-wrappers/grep2rg/rust/src/`**

- **Added** `main.rs`, `tests.rs`

**`integrations/pi/search-wrappers/grep2rg/src/`**

- **Added** `grep-descriptors.mjs`, `grep-files.mjs`, `grep-options.mjs`, `grep-output.mjs`,
  `grep-posix-spans.mjs`, `grep-runtime.mjs`, `grep-stdin.mjs`, `grep-unicode.mjs`, `grep-wrapper.mjs`

**`integrations/pi/search-wrappers/grep2rg/tools/`**

- **Added** `build-native.mjs`, `build-rust.mjs`

**`launchers/radiance/`**

- **Added** `README.md`

**`launchers/radiance/benchmarks/results/`**

- **Added** `pi-task-workloads.json`

**`launchers/radiance/client/`**

- **Added** `aimgr-v1.json`, `aimgr_client.py`, `backend.py`, `cache`, `error_report.py`,
  `worker_http.py`

**`launchers/radiance/docs/`**

- **Added** `COMPACTION_MEMORY.md`, `PI.md`, `PLAN_MODE.md`, `SEARCH_WRAPPERS.md`, `TOOL_REHYDRATION.md`

**`launchers/radiance/integrations/pi/`**

- **Added** `backend-lifecycle.json`, `models-coherence.json`, `models-qwen4-radiance.json`,
  `models-radiance-public-clean-snapshot.json`, `models-radiance-uncensored.json`, `models.json`

**`launchers/radiance/llm/shared/`**

- **Added** `pi-fleet-policy.json`

**`launchers/radiance/scripts/`**

- **Added** `deploy-pi-models-config`, `install-pi-client-profile`, `install-pi-coding-agent`,
  `pi-aimgr-monitor`, `pi-client-source-root`, `pi-qwen4-radiance`, `pi-radiance-connection`,
  `pi-radiance-launch-helper`, `pi-remote-qwen`, `pi-remote-qwen-aggressive`, `pi-remote-qwen-radiance`,
  `pi-restart-preload.mjs`, `pi-session-launch-model.mjs`, `pi_aimgr_telemetry.py`,
  `pi_client_source_root.py`, `pi_model_backend.py`, `pi_native_connection.py`,
  `pi_radiance_connection.py`, `pi_runtime_preload.py`, `qwen-compacted-history-query`

**`launchers/radiance/tests/`**

- **Added** `pi-client-paths.mjs`, `pi_client_paths.py`, `pi_prefix_lineage_provider_driver.mjs`,
  `test_aimgr_telemetry.py`, `test_backend_status.mjs`, `test_backend_telemetry_target.py`,
  `test_build_process_record.mjs`, `test_chat_release.py`, `test_compaction_continuity_sdk.mjs`,
  `test_compaction_token_count_sdk.mjs`, `test_compaction_workspace.mjs`, `test_dedicated_search.mjs`,
  `test_files_only_search.mjs`, `test_patch_pi_footer.py`, `test_patch_pi_internal_guard_retry.py`,
  `test_patch_pi_precontinuation_compaction.py`, `test_patch_pi_prefix_lineage.py`,
  `test_patch_pi_project_history.py`, `test_patch_pi_streaming_usage.py`,
  `test_patch_pi_tool_call_integrity.py`, `test_pi_aborted_context.mjs`, `test_pi_backends.mjs`,
  `test_pi_benchmark_suite.py`, `test_pi_build_manifest.py`, `test_pi_client_commands.mjs`,
  `test_pi_client_manifest.py`, `test_pi_client_restart.py`, `test_pi_coding_contexts.py`,
  `test_pi_coding_json_compaction.py`, `test_pi_compaction_editor.mjs`,
  `test_pi_connection_supervisor.py`, `test_pi_fleet_policy.py`, `test_pi_fleet_runtime_policy.py`,
  `test_pi_managed_backend_tty.py`, `test_pi_model_backend.py`, `test_pi_model_promotion.py`,
  `test_pi_model_switch_sdk.mjs`, `test_pi_native_connection.py`, `test_pi_offline_startup.py`,
  `test_pi_prefill_admission.py`, `test_pi_prefix_lineage.mjs`, `test_pi_radiance_client_restart.py`,
  `test_pi_runtime_preload.py`, `test_pi_session_history.py`, `test_pi_shell_policy.mjs`,
  `test_pi_task_workloads.py`, `test_pi_tool_call_integrity.py`, `test_pi_tool_output_condense.py`,
  `test_qwen_file_mutations.mjs`, `test_qwen_gpu_temperature.mjs`, `test_qwen_gpu_temperature.py`,
  `test_qwen_model_switch.mjs`, `test_qwen_scheduler_status.py`, `test_qwen_scheduler_telemetry.mjs`,
  `test_qwen_stock_compaction.mjs`, `test_qwen_tools.mjs`, `test_qwen_tools_sdk.mjs`,
  `test_radiance_backend.mjs`, `test_radiance_cache_extension.mjs`,
  `test_radiance_compaction_finish.mjs`, `test_radiance_compaction_spinner.mjs`,
  `test_radiance_connection.mjs`, `test_radiance_errors.mjs`, `test_radiance_errors_sdk.mjs`,
  `test_radiance_launcher_preflight.py`, `test_radiance_output_limits.mjs`,
  `test_radiance_port_allocation.py`, `test_radiance_priority.mjs`, `test_radiance_thinking.mjs`,
  `test_radiance_thinking_sdk.mjs`, `test_radiance_vm_bridge.mjs`, `test_running_build.mjs`,
  `test_running_build_title.mjs`, `test_running_build_title_sdk.mjs`,
  `test_running_build_title_tmux.mjs`, `test_searchtool_recovery.mjs`,
  `test_searchtool_recovery_sdk.mjs`, `test_shell_search_wrappers.mjs`, `test_standalone_client.py`,
  `test_stream_compaction_sdk.mjs`, `test_task_plan_opsec_sdk.mjs`, `test_tool_names_sdk.mjs`

**`launchers/radiance/tests/fixtures/`**

- **Added** `pi_0842_prefix_lineage_provider.js.gz`

**`launchers/radiance/tools/`**

- **Added** `benchmark_search_dispatch.mjs`, `check_pi_fleet_config.py`, `check_pi_fleet_runtime.py`,
  `check_pi_model_promotion.py`, `coherence_pi.py`, `pi_fleet_profile.py`

**`packages/agent/`**

- **Modified** `README.md`

**`packages/agent/src/`**

- **Modified** `agent-loop.ts`, `agent.ts`, `types.ts`

**`packages/agent/test/`**

- **Modified** `agent-loop.test.ts`, `agent.test.ts`

**`packages/ai/`**

- **Modified** `package.json`

**`packages/ai/src/`**

- **Modified** `legacy-api-aliases.ts`, `types.ts`

**`packages/ai/src/api/`**

- **Added** `qwen-prefix-lineage.d.mts`, `qwen-prefix-lineage.mjs`, `qwen-radiance.ts`,
  `qwen-transport-diagnostics.d.mts`, `qwen-transport-diagnostics.mjs`
- **Modified** `openai-completions.lazy.ts`, `openai-completions.ts`, `transform-messages.ts`

**`packages/ai/src/utils/`**

- **Modified** `event-stream.ts`, `streaming-json.ts`, `transcript.ts`

**`packages/ai/test/`**

- **Modified** `openai-completions-raw-stop-reason.test.ts`

**`packages/coding-agent/docs/`**

- **Modified** `cli.md`, `extensions.md`

**`packages/coding-agent/src/`**

- **Modified** `cli.ts`, `config.ts`, `index.ts`, `main.ts`

**`packages/coding-agent/src/cli/`**

- **Modified** `args.ts`

**`packages/coding-agent/src/core/`**

- **Added** `tool-name-compatibility.ts`
- **Modified** `agent-session.ts`, `messages.ts`, `prompt-templates.ts`, `sdk.ts`, `session-manager.ts`,
  `settings-defaults.ts`, `settings-manager.ts`, `slash-commands.ts`

**`packages/coding-agent/src/core/compaction/`**

- **Added** `successor.ts`
- **Modified** `compaction.ts`, `utils.ts`

**`packages/coding-agent/src/core/extensions/`**

- **Modified** `index.ts`, `runner.ts`, `types.ts`

**`packages/coding-agent/src/core/tools/`**

- **Added** `edit-plan-worker.ts`, `read-index.ts`
- **Modified** `bash.ts`, `edit-diff.ts`, `edit.ts`, `read.ts`, `render-utils.ts`, `write.ts`

**`packages/coding-agent/src/core/tools/renderers/`**

- **Modified** `bash.ts`, `edit.ts`, `write.ts`

**`packages/coding-agent/src/extensions/codemode/`**

- **Modified** `renderer.ts`

**`packages/coding-agent/src/modes/`**

- **Modified** `print-mode.ts`

**`packages/coding-agent/src/modes/interactive/`**

- **Added** `transcript-layout.ts`
- **Modified** `interactive-mode.ts`, `model-search.ts`, `tui-renderer.ts`

**`packages/coding-agent/src/modes/interactive/components/`**

- **Modified** `assistant-message.ts`, `bash-execution.ts`, `branch-summary-message.ts`,
  `compaction-summary-message.ts`, `custom-editor.ts`, `custom-entry.ts`, `custom-message.ts`,
  `diff.ts`, `footer.ts`, `mermaid.ts`, `model-selector.ts`, `skill-invocation-message.ts`,
  `tool-execution.ts`, `user-message.ts`

**`packages/coding-agent/src/modes/rpc/`**

- **Modified** `rpc-mode.ts`, `rpc-types.ts`

**`packages/coding-agent/src/utils/`**

- **Modified** `mime.ts`, `syntax-highlight.ts`

**`packages/coding-agent/test/`**

- **Added** `edit-call-streaming-preview.test.ts`
- **Modified** `assistant-message.test.ts`, `codemode-renderer.test.ts`,
  `collapsible-message-components.test.ts`, `default-tools-setting.test.ts`, `diff.test.ts`,
  `edit-tool-no-full-redraw.test.ts`, `footer-width.test.ts`, `interactive-mode-compaction.test.ts`,
  `interactive-mode-startup-input.test.ts`, `interactive-mode-status.test.ts`,
  `interactive-mode-suspend.test.ts`, `interactive-tui.test.ts`, `mermaid.test.ts`,
  `print-mode.test.ts`, `sdk-session-manager.test.ts`, `session-id-readonly.test.ts`,
  `settings-manager.test.ts`, `tool-execution-component.test.ts`, `tools.test.ts`

**`packages/coding-agent/test/session-manager/`**

- **Modified** `file-operations.test.ts`, `save-entry.test.ts`, `tree-traversal.test.ts`

**`packages/coding-agent/test/suite/`**

- **Added** `compaction-successor.test.ts`
- **Modified** `agent-session-compaction-model-overrides.test.ts`, `agent-session-compaction.test.ts`,
  `agent-session-prompt.test.ts`

**`packages/coding-agent/test/suite/regressions/`**

- **Modified** `4167-thinking-toggle-pending-tool-render.test.ts`,
  `6647-compaction-retries-transient-stream-drop.test.ts`, `7048-compaction-truncated-summary.test.ts`,
  `7253-manual-compact-during-response.test.ts`, `9340-9777-auto-compaction-cancellation.test.ts`,
  `pre-prompt-compaction-no-continue.test.ts`

**`packages/tui/src/`**

- **Added** `pi-streaming-screen.mts`, `tmux-history.ts`
- **Modified** `index.ts`, `layout.ts`, `terminal.ts`, `tui-alt-screen.ts`, `tui-main-screen.ts`,
  `tui.ts`, `utils.ts`

**`packages/tui/src/components/`**

- **Added** `pi-streaming-markdown.mts`
- **Modified** `alt-screen-flash.ts`, `box.ts`, `editor.ts`, `markdown.ts`, `text.ts`

**`packages/tui/test/`**

- **Modified** `markdown.test.ts`, `text.test.ts`, `tui-render.test.ts`, `virtual-terminal.ts`,
  `wrap-ansi.test.ts`

**`scripts/`**

- **Added** `fork_version.py`, `patch-pi-footer`, `patch-pi-internal-guard-retry`,
  `patch-pi-precontinuation-compaction`, `patch-pi-project-history`, `patch-pi-startup`,
  `patch-pi-streaming-render`, `patch-pi-streaming-usage`, `patch-pi-tool-call-integrity`,
  `pi-build-from-source`, `pi-build-manifest`, `pi-client-inventory`,
  `pi-compaction-replay-fixtures.mjs`, `pi-compaction-replay.mjs`, `pi-session-history`,
  `pi-streaming-markdown.mjs`, `pi-streaming-screen.mjs`, `pi_client_manifest.py`,
  `pi_client_restart.py`, `pi_control_path_patch.py`, `pi_edit_match_patch.py`,
  `pi_model_switch_patch.py`, `pi_precontinuation_patch_types.py`,
  `pi_precontinuation_presentation_patch.py`, `pi_precontinuation_session_patch.py`,
  `pi_radiance_footer_patch.py`, `pi_radiance_precontinuation_patch.py`,
  `pi_radiance_provider_patch.py`, `pi_radiance_tool_prefill_patch.py`, `pi_session_journal_patch.py`,
  `pi_shell_result_patch.py`, `pi_streaming_markdown_patch.py`, `pi_streaming_screen_patch.py`,
  `pi_terminal_output_patch.py`, `pi_transcript_history_patch.py`, `verify-chat-compatibility.mjs`,
  `verify-pi-client`
- **Modified** `build-coding-agent-bundle.mjs`

**`tests/`**

- **Added** `pi_test_support.py`, `test_action_receipts_sdk.mjs`, `test_aimgr_models.mjs`,
  `test_build_process_record.mjs`, `test_builtin_tool_descriptions_sdk.mjs`, `test_chat_parity.mjs`, `test_chat_profiles.mjs`,
  `test_compaction_branch_sdk.mjs`, `test_compaction_files.mjs`, `test_compaction_handoff.mjs`,
  `test_compaction_memory.mjs`, `test_compaction_records.mjs`, `test_compaction_replay.mjs`,
  `test_compaction_request_projection_sdk.mjs`, `test_compaction_restoration.mjs`,
  `test_compaction_tasks.mjs`, `test_context_block_deletion.mjs`, `test_context_picker.mjs`,
  `test_context_picker_sdk.mjs`, `test_control_path_sdk.mjs`, `test_dedicated_search.mjs`,
  `test_fork_version.py`, `test_pi_backends.mjs`, `test_pi_build_manifest.py`,
  `test_pi_client_commands.mjs`, `test_pi_client_manifest.py`, `test_pi_client_restart.py`,
  `test_pi_context_usage.mjs`, `test_pi_escape_stop_sdk.mjs`, `test_pi_footer.mjs`,
  `test_pi_model_switch_sdk.mjs`, `test_pi_restart_control.py`, `test_pi_sdk_tool_results.py`,
  `test_pi_session_history.py`, `test_pi_shell_policy.mjs`, `test_pi_startup_header.py`,
  `test_pi_startup_sdk.mjs`, `test_pi_streaming_render.mjs`, `test_pi_streaming_usage.mjs`,
  `test_pi_terminal_output_sdk.mjs`, `test_pi_tmux_tool_history.mjs`, `test_pi_transcript_history.mjs`,
  `test_pi_working_indicator.mjs`, `test_qwen4_cache_preview.mjs`, `test_qwen4_telemetry.mjs`,
  `test_qwen_api.mjs`, `test_qwen_cache_residency.mjs`, `test_qwen_cache_reuse_preview.mjs`,
  `test_qwen_file_mutations.mjs`, `test_qwen_gpu_temperature.mjs`, `test_qwen_model_switch.mjs`,
  `test_qwen_progress.mjs`, `test_qwen_response_metrics.mjs`, `test_qwen_scheduler_telemetry.mjs`,
  `test_qwen_shell_archive.mjs`, `test_qwen_shell_output.mjs`, `test_qwen_shell_process.mjs`,
  `test_qwen_shell_sdk.mjs`, `test_qwen_stock_compaction.mjs`, `test_qwen_tool_cycle_recorder.mjs`,
  `test_qwen_tool_cycle_timing.mjs`, `test_qwen_windows_ssh.mjs`, `test_radiance_backend.mjs`,
  `test_radiance_cache_extension.mjs`, `test_radiance_compaction.mjs`,
  `test_radiance_compaction_progress.mjs`, `test_radiance_compaction_sdk.mjs`,
  `test_radiance_compaction_spinner.mjs`, `test_radiance_connection.mjs`, `test_radiance_errors.mjs`,
  `test_radiance_priority.mjs`, `test_radiance_thinking.mjs`, `test_searchtool_recovery_sdk.mjs`,
  `test_searchtool_recovery_suffix.mjs`, `test_session_journal_sdk.mjs`, `test_task_plan.mjs`,
  `test_task_plan_sdk.mjs`, `test_task_plan_state.mjs`, `test_tool_names.mjs`,
  `test_tool_turn_rehydrate.mjs`, `test_tool_turn_rehydrate_sdk.mjs`, `test_transport_diagnostics.mjs`,
  `test_transport_diagnostics_sdk.mjs`, `test_viewer_keys.mjs`

**`tools/`**

- **Added** `sync_search_wrappers.py`

</details>
