// Run the same selection, prompt and /load contract in the launcher suite.
// Keep the controller fixtures with the extension they exercise.
import { pathToFileURL } from "node:url";
import { piClientPath } from "./pi-client-paths.mjs";

await import(pathToFileURL(piClientPath("tests", "test_qwen_model_switch.mjs")));
