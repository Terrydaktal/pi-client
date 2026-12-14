import { convertToLlm } from "@earendil-works/pi-coding-agent";
import * as piAi from "@earendil-works/pi-ai";
import * as piCompat from "@earendil-works/pi-ai/compat";
import install from "./qwen4-telemetry.mjs";
import installPriority from "./qwen-radiance-priority.mjs";

export default function qwen4Telemetry(pi) {
  if (process.env.QWEN_PI_NATIVE_PRIORITY === "1") installPriority(pi);
  const projectSimpleOpenAICompletions = Reflect.get(piCompat, "projectSimpleOpenAICompletions");
  const previewProvider = typeof projectSimpleOpenAICompletions === "function"
    ? { convertToLlm, projectSimpleOpenAICompletions,
      getCurrentTools: Reflect.get(piAi, "getCurrentTools"), getToolStateChanges: Reflect.get(piAi, "getToolStateChanges") }
    : undefined;
  install(pi, { previewProvider });
}
