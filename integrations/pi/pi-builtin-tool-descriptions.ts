import {
  createBashToolDefinition, createEditToolDefinition, createFindToolDefinition,
  createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition,
  createWriteToolDefinition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const maxKiB = DEFAULT_MAX_BYTES / 1024;

export const builtinToolDescriptions = {
  read: `Open a known local file by path. For text, offset is the first line (starting at 1) and limit is the number of lines. Each response holds up to ${DEFAULT_MAX_LINES} lines or ${maxKiB} KiB. Continue at the offset shown if you need more. JPEG, PNG, GIF, WebP and BMP files are returned as images.`,
  bash: `Run a local shell command in the session working directory for builds, tests, version control or other command-line work. Returns combined stdout and stderr. Large output is limited to the last ${DEFAULT_MAX_LINES} lines or ${maxKiB} KiB, with a temporary file for the full output. Set timeout in seconds when the command needs a deadline.`,
  edit: "Change selected text in one existing local file. Supply its path and an edits array of oldText/newText pairs. Each oldText must occur exactly once in the original file, including whitespace. Each newText replaces that occurrence. Use separate entries for disjoint changes and combine overlapping changes into one replacement.",
  write: "Create a local text file or replace its entire contents. Supply the destination path and the complete new content. Missing parent directories are created. For a targeted change to an existing file, use an exact text edit.",
  grep: `Search the text of a local file or directory tree. Supply a regular expression, or set literal to true for an exact string such as an error message. Returns matching lines with paths and line numbers. Use glob to restrict filenames and context for surrounding lines. Respects .gitignore by default. The default limit is 100 matches and output is capped at ${maxKiB} KiB.`,
  find: `Find local files and directories recursively by name using a glob such as '*.ts'. Start at path, which defaults to the session working directory. Returns matching paths relative to the search directory and respects .gitignore. The default limit is 1000 entries and output is capped at ${maxKiB} KiB.`,
  ls: `List the immediate children of one local directory, including dotfiles. Defaults to the session working directory. Entries are sorted by name and directories end in '/'. The default limit is 500 entries and output is capped at ${maxKiB} KiB.`,
};

type ObjectFields = Record<string, unknown>;
const isObject = (value: unknown): value is ObjectFields => typeof value === "object" && value !== null && !Array.isArray(value);

// Plain Pi has no description setter. Edit only outbound tool declarations so
// custom filesystem operations, tool provenance and the active registry survive.
export default function describeBuiltins(pi: ExtensionAPI) {
  const factories = [createReadToolDefinition, createBashToolDefinition, createEditToolDefinition,
    createWriteToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition];
  const stock = new Map(factories.map(create => {
    const { name, description } = create(process.cwd());
    return [name, description];
  }));
  pi.on("before_provider_request", ({ payload }) => {
    if (!isObject(payload)) return;
    const active = new Set(pi.getActiveTools());
    const originals = new Map(pi.getAllTools().filter(tool => active.has(tool.name) && tool.sourceInfo.source === "builtin" &&
      stock.get(tool.name) === tool.description).map(tool => [tool.name, tool.description]));
    if (!originals.size) return;
    let changed = false;
    function describe(value: unknown) {
      if (!isObject(value) || typeof value.name !== "string" || typeof value.description !== "string") return value;
      // Anthropic OAuth capitalizes names such as Read and Bash on the wire.
      const name = "input_schema" in value ? value.name.toLowerCase() : value.name;
      if (originals.get(name) !== value.description) return value;
      changed = true;
      return { ...value, description: builtinToolDescriptions[name as keyof typeof builtinToolDescriptions] };
    }
    function describeGroup(group: unknown) {
      if (!isObject(group)) return group;
      if (Array.isArray(group.functionDeclarations)) { // Gemini
        return { ...group, functionDeclarations: group.functionDeclarations.map(describe) };
      }
      if (isObject(group.function)) return { ...group, function: describe(group.function) }; // Chat Completions, Mistral
      if (isObject(group.custom)) return { ...group, custom: describe(group.custom) }; // OpenAI custom grammar
      if (isObject(group.toolSpec)) return { ...group, toolSpec: describe(group.toolSpec) }; // Bedrock
      return describe(group); // Responses, Anthropic
    }
    function describeTools(container: ObjectFields) {
      return Array.isArray(container.tools) ? { ...container, tools: container.tools.map(describeGroup) } : container;
    }
    const next = { ...describeTools(payload) };
    for (const key of ["config", "request", "toolConfig"]) {
      const nested = payload[key];
      if (isObject(nested) && Array.isArray(nested.tools)) next[key] = describeTools(nested);
    }
    if (changed) return next;
  });
}
