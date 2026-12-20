# Compaction continuation replay

The replay scores what Pi does after compaction. It runs manual compaction through the SDK, reopens the selected branch for the next assistant turn, and checks the resulting file, verification result, and tool attempts. All histories, files, receipts, and archived tool outputs are synthetic.

The cases exercise an old constraint, a user correction that supersedes the original request, a completed one-shot action, and a failed tool run whose exact correction tag can be retrieved through the production archive reader. Each case has an independent artifact oracle. The model can inspect its own acceptance-test outcome, and the report records failed tool attempts as well as the final state.

## Run the simulated checks

Use the built SDK under `node_modules/@earendil-works`, or point `QWEN_TEST_PI_ROOT` at a disposable build of the same source change.

```bash
node --test tests/test_compaction_replay.mjs
```

The loopback checks cover the Qwen 3.8 legacy checkpoint protocol, Qwen4 SDK checkpoint path, repeated compactions, archive recovery, and paired scoring. Their model responses are simulated.

## Run with models

Provide a JSON config containing one profile per model. Supply the exact provider and model ID, API compatibility options, context window, maximum output, and base URL from the test endpoint's model definition. Qwen 3.8 needs the legacy `/tokenize` and `/v1/completions` endpoints. The Qwen4 direct replay fixture uses `/v1/chat/completions/cache-preview` for token counts. These are engine test endpoints. A normal aimgr connection uses the [managed route table](../integrations/pi/qwen-api.mjs). Use authorised inference-only test deployments.

The following profile illustrates the setting names. Set the URL, model limits, and authentication for your test deployment. The `apiKeyEnv` field is optional for an endpoint that accepts an unauthenticated test key.

```json
{
  "repetitions": 3,
  "checkpoints": 3,
  "profiles": [
    {
      "id": "qwen4",
      "sdkRoot": "/path/to/test-build/node_modules/@earendil-works",
      "model": {
        "provider": "qwen4-r9700",
        "id": "qwen4-35b-a3b-uncensored",
        "api": "openai-completions",
        "baseUrl": "http://127.0.0.1:18084/v1",
        "reasoning": true,
        "contextWindow": 1048576,
        "maxTokens": 8192
      },
      "thinking": "off",
      "keepRecentTokens": 400,
      "backgroundBatches": 4,
      "requestTimeoutMs": 180000
    }
  ]
}
```

For Qwen 3.8 use provider `qwen-r9700` and model `qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate` with the limits and compatibility options of the authorized endpoint. Configure both profiles to report results separately for each. Settings such as thinking level and continuation temperature are fixed across each profile's arms. Increase `backgroundBatches` to exercise longer contexts.

To compare trigger timing on identical inputs, duplicate a profile with a different ID and set `compactAtDepths` to the chosen boundaries, such as `[1, 3]` or `[2]`. Each depth still gets a continuation probe. These schedules change when compaction runs in the experiment.

By default one model both summarizes and continues. Provide `summaryModel` as a second model definition to measure a different summarizer with the same successor. Set `summaryApiKeyEnv` if the summarizer needs a key and `summaryThinking` if it needs a distinct thinking level. The runner opens the same selected branch with the configured successor after compaction.

By default the runner uses the current checkout's extensions and sets `PI_COMPACTION_VARIANT` to `baseline`, `prompt`, or `structured`. Add an `arms` object keyed by `baseline`, `prompt`, `structured`, or `full-history` to point an arm at a different `sdkRoot`, `sourceRoot`, or list of `extensions`. Relative source and SDK paths resolve from the config file. Extension paths resolve from the source root. The same production archive reader is available in each arm.

```bash
node scripts/pi-compaction-replay.mjs --config /tmp/compaction-profiles.json > /tmp/compaction-replay.json
```

Use `--profile` or `--case` to select a subset. `--require-pass` reports a nonzero exit if any structured continuation fails.

## Read the report

Each repetition starts with matching scripted messages. Every depth adds the same input to the corresponding session. The runner tests the successor from a branch at that depth and returns to the checkpoint before adding the next segment. Failed or divergent successor actions never feed back into the paired experiment. The snapshot digest covers the scripted messages and the model identity. Session-generated IDs and checkpoints vary across arms.

Compare runs from the same profile, fixture, repetition, and depth. Each scored pair shows pass or fail for both arms, constraint and repeat deltas, and time and token differences through a successful acceptance test when both sides reach it. The full-history arm uses the same scripted messages without manual compaction. When its provider reports context overflow, the report records that the full-history comparison was unavailable at that depth.

Per-run usage comes from provider reports. Missing token accounting is recorded as `null`. Cost fields follow the profile's model rates. `throughVerifiedAction` includes the current compaction and continuation until the first passing verification call. The chain fields include prior compactions for the same run. The report also includes failed compactions and requests made to count tokens. Measurements exclude creation and cleanup of the disposable workspace.
