#!/usr/bin/env node
import { VERSION } from "./config.ts";

const args = process.argv.slice(2);
if (process.platform !== "win32" && args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
	console.log(VERSION);
} else {
	// The bundled launcher loads this module with require() and the compile cache.
	void Promise.all([import("./cli/setup.ts"), import("./main.ts")])
		.then(([{ setupCli }, { main }]) => {
			setupCli();
			return main(args);
		})
		.catch((error: unknown) => {
			console.error(error);
			process.exitCode = 1;
		});
}
