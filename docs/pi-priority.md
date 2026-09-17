`/priority` shows the current chat's saved scheduling priority. New chats and
forks start at **0**. `/priority 0`, `/priority 1` and `/priority 2` change it,
including while Pi is generating or executing a tool.

| Setting | Behavior against a lower-priority chat |
| --- | --- |
| 0 | Existing scheduling: finish the model response; give a tool two seconds to return before switching; retain the existing fairness deadline. |
| 1 | Wait for the GPU owner's response boundary, then retain the GPU for the entire answer, including tools. If already on the GPU, retain it immediately. |
| 2 | Park the other response at the next safe synchronous scheduling step, then retain the GPU for the entire answer, including tools. |

**Equal priorities always use the existing scheduling policy**, including the
two-second tool grace and thirty-second fairness override. Priority 1 or 2 does
not reserve the GPU while the chat is idle. The saved setting survives resume
and compaction; answer ownership ends at Pi's `agent_settled` event, after its
tool loop and automatic continuations finish. New answers reuse the setting.

“Immediately” cannot interrupt a GPU kernel or an in-progress cache transfer.
Priority 2 waits for a safe boundary and uses the existing flush barrier and
RAM/GPU bank handover. The other request remains open, with its computed token
position, speculative tokens, allocator references and V2 request-state slot
retained. It is not aborted or sent through vLLM's cache-freeing preemption.
The qualified configuration has two persistent request slots and dispatches
one request at a time. A request cannot interrupt when doing so would exceed
the available slots or overwrite an unfinished cache restore.

Pi sends a small CPU control request on start/change/release and renews active
nonzero ownership every ten seconds. A lost client stops reserving the GPU
after sixty seconds. Ordered sequence numbers reject delayed updates after
release. Default priority 0 adds no heartbeat. No model request, prompt text,
tool argument or artificial user message is involved. The waiting spinner
names the higher-priority chat and says it retains the GPU through tools until
its answer finishes; waiting time stays excluded from generation throughput.

The command is installed through `qwen-radiance-cache.mjs`, so the Whonix
runtime bundle includes it automatically. The VM relay accepts only the
validated priority operation, maps the guest chat into its existing namespace,
and forwards it through a bounded control connection independently of occupied
inference slots.

Activation requires deploying the updated backend patch/guard/scheduler and
regenerated bindings, updating the Whonix relay/runtime bundle, restarting the
backend, then reloading Pi's extensions in every open window. `/reload` alone
cannot add the backend utility method. Snapshot **data ABI is unchanged**;
priority does not require rebuilding saved context. An old backend must report
an unconfirmed priority change instead of pretending it took effect.

CPU verification covers all nine pairs of priorities, response and tool
boundaries, safe-step parking/resumption, compaction generation replacement,
lease expiry, stale/invalid controls, conflicting clients, Pi persistence and
release ordering, VM namespace isolation and telemetry. These are regression
tests; GPU execution and live handover latency remain to be validated with the
user's permission. Existing conformance reports remain historical evidence for
the source hashes they recorded.
