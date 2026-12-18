import assert from "node:assert/strict";
import test from "node:test";
import { chatUrl } from "../integrations/pi/qwen-api.mjs";

test("aimgr routes apply to both shared and dedicated SSH forwards", () => {
  const forwards = { env: { QWEN_AIMGR_PORTS: "8015,18084" } };
  for (const [operation, path] of Object.entries({
    health: "health", models: "models", stats: "stats", sessions: "sessions",
    tokenize: "tokenize", scheduling: "scheduling", prepareCompaction: "prepare-compaction",
    completeText: "text-completions", preview: "cache/preview", prefetch: "cache/prefetch-snapshot",
    checkReuse: "cache/check-reuse", warmGrammar: "warm-tool-grammar",
  })) {
    for (const port of [18000, 8015, 18084]) {
      const origin = "http://127.0.0.1:" + port;
      assert.equal(chatUrl(origin + "/v1", operation, forwards), origin + "/v1/chat/" + path);
    }
  }
  assert.equal(chatUrl("http://127.0.0.1:18000", "health", {}), "http://127.0.0.1:18000/v1/chat/health");
  assert.equal(chatUrl("http://127.0.0.1:8015/v1", "models", { ...forwards, model: "qwen+test" }),
    "http://127.0.0.1:8015/v1/chat/models?model=qwen%2Btest");
  for (const base of ["http://127.0.0.1:801", "http://127.0.0.1:8084", "http://example.com:18000"]) {
    assert.equal(chatUrl(base, "preview", forwards), base + "/v1/chat/completions/cache-preview");
  }
});
