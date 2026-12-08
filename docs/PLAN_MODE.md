# Persistent plans and read-only planning

Pi tracks substantial tasks through the `manage_task_plan` tool. The saved plan contains
a goal, ordered steps with stable IDs, constraints, notes, relevant file paths
and source/evidence entry IDs. Normal execution can create and update this plan
while work proceeds; simple one-step work does not need a plan. Tracking a plan
does not add an approval step.

Read-only planning is an explicit user-selected mode:

| Command | Effect |
| --- | --- |
| `/plan` | Toggle read-only planning and ordinary execution. |
| `/plan on` | Enable read-only planning. |
| `/plan off` or `/plan execute` | Resume ordinary execution. |
| `/plan show` | Display the current filtered plan, up to 12,000 characters, without a model request. |
| `/plan clear` | Clear the active plan and preserve its history. If the current snapshot is unreadable, recover in read-only mode. |

The status line shows `plan: read only` in planning mode and `task plan` when
ordinary execution has a saved plan. The model cannot change execution mode
through `manage_task_plan`; resuming execution requires the user command.

## Plan updates

The model uses `manage_task_plan` actions `create`, `update`, `revise`, `show` and `clear`.
`create` requires a goal and steps, and cannot overwrite an existing plan.
`update` patches steps by their existing IDs. `revise` can replace the ordered
step list and add or remove steps. Omit the ID for a new step to allocate the next
generated ID, such as `s1`. Those IDs are reserved for the allocator within the
current plan. Supplied constraints, notes and file lists replace their
corresponding fields. An update that leaves the plan and its source links
identical needs no new snapshot.

Steps use `pending`, `in_progress`, `completed` or `blocked`, with at most one
step in progress and 30 steps total. For example, the model can create:

```json
{
  "action": "create",
  "goal": "Add the requested CLI option",
  "relevantFiles": ["src/cli.mjs"],
  "steps": [
    { "title": "Inspect option handling", "status": "in_progress" },
    { "title": "Implement the option" },
    { "title": "Verify the resulting behavior" }
  ]
}
```

New source links default to the latest user message. Each explicit source list
accepts up to eight IDs. Retained plan text keeps its existing source links, and
step updates accumulate links across user turns. Source and evidence IDs must
exist on the selected session branch. Completion statuses and evidence notes
are model-reported claims. Use `pi_session_search` to inspect cited entries.

`manage_task_plan show` displays a bounded overview. Use the displayed step ID
or one-based index as `stepId` or `stepIndex` to inspect a step. Plan sections
include `goal`, `steps`, `files`, `constraints`, and `notes`. For an individual
step, choose `files`, `evidence`, or `sources`. When a detail page shows an
`offset`, pass it back with the same selectors to continue through that view.
`maxChars` sets the character ceiling, and tool results also respect the
client's configured UTF-8 byte ceiling.

## Persistence and context

Versioned `qwen-task-plan` custom entries store complete structured snapshots in
Pi's session JSONL. State is replayed from the selected root-to-leaf branch, so
resume, compaction and branch navigation recover that branch's plan. Sibling
plans are not imported, and a cleared plan is not resurrected from older entries.

When needed, the extension adds a bounded hidden view of the current plan to
active context. A matching view already present in context suppresses a
duplicate. Compacted requests recover this view from the selected branch's
filtered state. Set `QWEN_PI_PLAN_CONTEXT_MAX_CHARS` to adjust the 3,000-character
default, up to 12,000 characters. The overview gives space to constraints and
actionable steps before detailed file and evidence lists.

`/context` exclusions suppress linked goals, steps, constraints, notes, files and
evidence, including dependencies on tool groups and compacted ancestors. Old
plan context is withheld when its linked sources are excluded. Historical plan
tool arguments and results are withheld from requests and compaction when they
depend on excluded sources. Historical free-form checkpoint prose may still
describe earlier context. Saved metadata remains available for user recovery.
Pi's loaded project instructions remain in
its system prompt, separate from plan records and compaction restoration.

## Read-only tools

Read-only mode permits known implementations of read/search/list tools,
`pi_session_search`, `rehydrate_tool_result` and `manage_task_plan` metadata updates.
Tool provenance is checked; a custom tool with the same name does not gain
permission automatically. File edits, writes, tests and unknown tools are blocked.

`run_shell_command` accepts one parsed literal foreground command in read-only
mode. The allowlist covers `pwd`, `cat`, `ls`, `head`, `tail`, `wc`, `stat`,
`tree`, `rg`, `fd`, and Git index metadata through `git ls-files`. Pi executes the
validated system binary and arguments directly with a fixed environment. Shell
operators, pipelines, redirects, expansions, escapes, newlines and unknown
options are blocked. The SDK's native `bash` tool and user `!` and `!!` commands
are blocked in this mode. If the latest saved snapshot is invalid, use
`/plan clear` to recover in read-only mode and `/plan execute` when ready.

The gate checks Pi tool dispatch; it is not an operating-system sandbox. Enter
`/plan execute` before implementation or verification commands. See
[Coherence's compaction guide](../../../tasks/vllm-coherence/docs/COMPACTION_MEMORY.md) for the bounded handoff of plans,
file snapshots and historical execution reminders.
