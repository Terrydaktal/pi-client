# Radiance chat automatic continuation

Enabled by `scripts/pi-remote-qwen-radiance` when launched from the physical
directories:
- `/home/example/projects/recovery-5` (session `01940001-0000-7000-8000-000000000001`)
- `/home/example/projects/recovery-3` (session `01940003-0000-7000-8000-000000000003` or `01940002-0000-7000-8000-000000000002`)
- `/home/example/projects/recovery-4` (session `01940004-0000-7000-8000-000000000004`)

The extension independently requires that each directory matches in both Pi's
context and session header, with the Qwen OpenAI-compatible provider and the
corresponding authorized session ID. Other sessions and working directories are
unaffected. The change takes effect on the next launch of that session with this
launcher; it does not patch an already-running Pi.

The launcher explicitly loads `qwen-searchtool-recovery.mjs` because its
`--no-extensions` flag disables normal discovery. The dependency is checked
before any remote startup. The backend, tokenizer, model, tool schemas, sampling,
and snapshot ABI are unchanged. No old transcript or snapshot was edited.

## Behaviour

- Recognized structured-output failures, short unquoted action announcements,
  and reasoning-only stops get a queued automatic continuation, up to twice per
  real user message. The model creates the new call; no arguments are fabricated.
- Earlier text/reasoning stays in history. Failed partial tool entries cannot
  dispatch. The extension avoids Pi's older error-retry path, which removes the
  failed message. It does not hide the original failure or restart successful
  tool steps as a replay of the user turn.
- Identical completed tool calls (same name and canonicalized argument values)
  emitted by the recovering response are blocked before execution, even under
  new call IDs. Semantically equivalent commands with different arguments cannot
  be universally identified by this check. Recovery instructions also explicitly
  tell the model to use existing results and respect pending approval.
- Cancellation and queued/steered user input take precedence. Ordinary answers,
  quoted/fenced examples, conditional promises and approval questions do not
  trigger the short-announcement heuristic. It is a heuristic, not proof of
  intent or of the cause of the original stop.
- Context/token limits, ordinary transport errors, and tool execution errors
  retain their existing handling; this extension does not blindly retry them.
- The hidden continuation message is a normal durable Pi custom-message entry.
  It carries a reason and attempt number. Reload restores its budget from the
  session branch, preventing unlimited retries through reload. After two failures,
  a visible warning ends recovery rather than spinning indefinitely.

This is a client continuation mechanism, distinct from the isolated parser and
generation-grammar candidates in `experiments/radiance-public`. It does not
claim to fix every malformed generation or prove backend numerical equivalence.

## Validation

```bash
node --test tests/test_searchtool_recovery.mjs tests/test_searchtool_recovery_sdk.mjs
shellcheck scripts/pi-remote-qwen-radiance
shfmt -d scripts/pi-remote-qwen-radiance
```

28 tests passed with no skips on the installed Pi 0.84.2 runtime. Three actual
Pi scheduling tests used a fully in-memory provider and a number-lookup tool:
protocol failure, a dangling action announcement, and reasoning with no final
outcome. Each continued automatically to a final answer, retained the earlier
output, and blocked the duplicate completed lookup. Dedicated unit tests verify
that searchtool, money, and moneychat chats each receive task-specific
instructions and status updates, while mismatched paths/sessions are rejected.
No network request, GPU generation, real search or user-session action was executed by those tests.

The local launcher dry run also passed from searchtool, money, and moneychat directories.
This is not a claim that a new real generation has already been observed.
