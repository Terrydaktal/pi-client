# Radiance chat automatic continuation

The Pi client enables recovery from omitted tool announcements for every session
on a supported Radiance model. Locally listed sessions can also recover from
malformed structured output and reasoning-only stops. For those sessions, the
configured ID must match the session ID. The configured project directory must
match both Pi's current directory and the directory recorded for the session.
See Local configuration in the Pi client guide for setup instructions.

Restart Pi or run `/reload` while idle after changing the recovery configuration.

## Behaviour

- A normal provider stop ending with a colon or a short action announcement,
  without a tool call, gets a queued internal continuation after `agent_end`. A colon in a
  streaming response is never a trigger. The final response is checked again at
  the end of the run, so a later tool step or completed answer cancels the pending
  recovery.
- A trailing colon is sufficient, including `Results:` and trailing whitespace.
  It does not need an action verb, a particular wording, or a short paragraph;
  this rule also applies inside unfinished code and quotations. Without a final
  colon, explicit announcements ending with a full stop still use the wording
  heuristic. That fallback handles balanced inline commands and Markdown emphasis
  but excludes quotations, fenced/indented code, headings, conditional promises,
  questions and permission requests.
- Recovery is bounded to two continuations per real user message. The model
  creates the complete call; no command or tool arguments are fabricated.
- The previously enabled structured-output and reasoning-only recovery follows
  the same bound within the sessions configured locally.
- Earlier text/reasoning stays in history. Failed partial tool entries cannot
  dispatch. The extension avoids Pi's older error-retry path, which removes the
  failed message. It does not hide the original failure or restart successful
  tool steps as a replay of the user turn.
- Identical completed tool calls (same name and canonicalized argument values)
  emitted by the recovering response are blocked before execution, even under
  new call IDs. Semantically equivalent commands with different arguments cannot
  be universally identified by this check. Recovery instructions also explicitly
  tell the model to use existing results and respect pending approval.
- Cancellation and queued/steered user input take precedence. A colon requests
  continuation, never grants user approval. Recovery still tells the model to
  respect pending approval and give a final answer if the task is already complete.
  The colon rule is a chosen recovery policy, not proof of the original stop's cause.
- Context/token limits, ordinary transport errors, and tool execution errors
  retain their existing handling; this extension does not blindly retry them.
- The continuation uses Pi's `sendMessage` with `display: false`, rather than
  `sendUserMessage`. No visible or persisted user `go ahead` entry is created.
  There is still a small durable **extension** entry containing the instruction,
  reason and attempt number. Reload restores its budget from these entries, and
  the stable appended context avoids removing a temporary instruction from the
  middle of a cached prefix on the next tool turn. It is hidden from the normal
  chat UI, not erased from diagnostics.
- Recovery uses a temporary working message; it does not pin a footer status.
  After two attempts a warning reports that recovery stopped.

## Validation

```bash
node --test tests/test_searchtool_recovery_suffix.mjs tests/test_searchtool_recovery_sdk.mjs
```

The tests use a synthetic provider and number lookup tool. They cover a locally
configured session, a new Radiance session, announcement wording, the retry
budget, preservation of earlier output, and duplicate tool call prevention.
