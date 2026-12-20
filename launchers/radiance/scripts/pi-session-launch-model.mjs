import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const { cli, options, clientProfile, residentProviders } = JSON.parse(readFileSync(0, "utf8"));
const { piBackendFor } = await import(pathToFileURL(join(clientProfile, "integrations/pi/pi-backends.mjs")));
const cliDirectory = dirname(cli);
const sdkDist = basename(cliDirectory) === "bundle" ? dirname(cliDirectory) : cliDirectory;
const fromSdk = (file) => import(pathToFileURL(join(sdkDist, "core", file)));
const { buildSessionContext, findMostRecentSession, loadEntriesFromFile, migrateSessionEntries, SessionManager } =
  await fromSdk("session-manager.js");

let session, savedModel;
let existingSession = false;
if (!options["--no-session"] && !options["--fork"]) {
  const sessionDir = options["--session-dir"];
  session = options["--session"];
  if (!session && !options["--resume"] && options["--continue"]) {
    session = findMostRecentSession(sessionDir, process.cwd());
  } else if (!session && options["--session-id"]) {
    const sessions = await SessionManager.list(process.cwd(), sessionDir);
    session = sessions.find((entry) => entry.id === options["--session-id"])?.path;
  }
  const file = session ? statSync(session, { throwIfNoEntry: false }) : undefined;
  existingSession = Boolean(file?.isFile() && file.size > 0);
  if (existingSession && !options["--model"]) {
    // Route lookup must leave even older journals untouched before Pi opens them.
    const entries = loadEntriesFromFile(session);
    if (entries.length === 0) throw new Error(`Session file is not a valid Pi session: ${session}`);
    migrateSessionEntries(entries);
    savedModel = buildSessionContext(entries.slice(1)).model;
    if (!savedModel?.provider || !savedModel.modelId) savedModel = undefined;
  }
}

let model;
if (residentProviders) {
  // Older running supervisors expect a probe decision before the reply.
  const eligible = !savedModel && !options["--resume"] && !options["--fork"];
  process.stdout.write(JSON.stringify({ eligible }) + "\n");
}
if (savedModel || options["--model"]) {
  const { ModelRuntime } = await fromSdk("model-runtime.js");
  const { ReadOnlyAuthStorage } = await fromSdk("auth-storage.js");
  const runtime = await ModelRuntime.create({ credentials: new ReadOnlyAuthStorage(join(process.env.PI_CODING_AGENT_DIR, "auth.json")) });
  if (savedModel) {
    model = runtime.getModel(savedModel.provider, savedModel.modelId);
  } else {
    const { resolveCliModel } = await fromSdk("model-resolver.js");
    model = resolveCliModel({ cliProvider: options["--provider"], cliModel: options["--model"],
      cliThinking: options["--thinking"], modelRuntime: runtime }).model;
  }
}

// This field selects a Radiance supervisor, not the worker serving the chat.
// Gateway models use the shared aimgr selector, just as they do on /model.
const profile = model && piBackendFor(model);
const backend = !model ? "qwen38" : profile?.managedConnection === "aimgr-chat"
  ? "other" : profile?.managedBackend ?? "other";
process.stdout.write(JSON.stringify({ savedModel, session, backend, existingSession, unavailableSavedModel: Boolean(savedModel && !model) }));
