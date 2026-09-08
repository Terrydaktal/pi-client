// Static imports let Pi's extension loader resolve its own exact package aliases.
// Keep the core adapter dependency-injected so its failure paths run in node:test.
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { streamSimpleOpenAICompletions } from "@earendil-works/pi-ai/compat";
import { installRadianceCompaction } from "./qwen-radiance-compaction.mjs";

export default function radianceCompaction(pi) {
  installRadianceCompaction(pi, { convertToLlm, streamSimpleOpenAICompletions });
}
