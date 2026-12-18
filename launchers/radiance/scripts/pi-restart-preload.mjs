import { closeSync, readSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [, , cliLink, cliTarget, channel] = process.argv;
const fd = Number(channel);
const entry = pathToFileURL(cliTarget);
process.argv = [process.execPath, cliLink];

function readExactly(size) {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, null);
    if (!count) throw new Error("Incomplete Pi startup request");
    offset += count;
  }
  return bytes;
}

try {
  // Loading the pinned SDK does not run the CLI, open the session or load extensions.
  await import(new URL("./main.js", entry));
  const size = readExactly(4).readUInt32BE();
  const launch = JSON.parse(readExactly(size).toString("utf8"));
  for (const [key, value] of Object.entries(launch.environment)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  process.argv.push(...launch.args);
  writeSync(fd, "1");
  if (readExactly(1)[0] !== 1) throw new Error("Pi startup request withdrawn");
} catch {
  // Without an acknowledgement the launcher starts the ordinary entry point.
  process.exit(1);
} finally {
  closeSync(fd);
}

await import(entry.href);
