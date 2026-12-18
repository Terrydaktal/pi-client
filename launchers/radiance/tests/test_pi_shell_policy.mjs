import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { piExtensionUrl } from "./pi-client-paths.mjs";

const { withShellPolicy, managedShellSyntaxError } = await import(piExtensionUrl("qwen-shell-policy.mjs"));
const { executeLinuxShell } = await import(piExtensionUrl("qwen-shell-command.mjs"));
const { withSearchWrappers } = await import(piExtensionUrl("qwen-shell-search-wrappers.mjs"));

function run(command, env = process.env) {
    const context = withSearchWrappers(withShellPolicy({ command, env }, "/bin/bash"), "/bin/bash");
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", context.command], {
        encoding: "utf8", env: context.env, timeout: 3000,
    });
    assert.ifError(result.error);
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("Bash reports the failing stages of the final ordinary pipeline", () => {
    assert.deepEqual(run("false | tail -n 2"), { code: 1, stdout: "", stderr: "Pipeline stage 1 exited with code 1\n" });
    assert.deepEqual(run("bash -c 'exit 7' | bash -c 'exit 9' | cat"), {
        code: 9, stdout: "", stderr: "Pipeline stage 1 exited with code 7\nPipeline stage 2 exited with code 9\n",
    });
    const prefixed = "export MARKER=ok\ncat <<'END' >/dev/null\n' shell-looking data | head\nEND\n" +
        'bash -c \'trap : EXIT; set -o pipefail; test "$MARKER" = ok && exit 13\' | cat | tail -2 # bounded';
    assert.deepEqual(run(prefixed), { code: 13, stdout: "", stderr: "Pipeline stage 1 exited with code 13\n" });
    assert.deepEqual(run("(exit 11) | tail"), { code: 11, stdout: "", stderr: "Pipeline stage 1 exited with code 11\n" });
    assert.deepEqual(run('false | cat >&2'), { code: 1, stdout: "", stderr: "Pipeline stage 1 exited with code 1\n" });
});

test("early head, silent success, explicit recovery and unrelated SIGPIPE keep distinct results", () => {
    assert.deepEqual(run("yes | head -n 1 | cat"), { code: 0, stdout: "y\n", stderr: "" });
    assert.deepEqual(run("bash -c 'exit 141' | cat"), { code: 141, stdout: "", stderr: "Pipeline stage 1 exited with code 141\n" });
    for (const command of ["true", "true | cat", "false | cat || true", "set +o pipefail; false | cat",
            "false | cat; exit 0", "! true | false", "set -e; true | cat", "trap 'exit 0' EXIT; false | cat"]) {
        assert.deepEqual(run(command), { code: 0, stdout: "", stderr: "" }, command);
    }
    assert.deepEqual(run('false | cat; printf "%s" "${PIPESTATUS[*]}"'), { code: 0, stdout: "1 0", stderr: "" });
    assert.deepEqual(run('set -o pipefail; false | cat || printf recovered'), { code: 0, stdout: "recovered", stderr: "" });
    assert.equal(run("exit 23").code, 23);
    for (const shell of ["/bin/sh", "/usr/bin/fish"]) {
        const context = { command: "false | tail" };
        assert.equal(withShellPolicy(context, shell), context);
    }
});

test("warn for a long foreground sleep and leave short probes, background waits and data alone", () => {
    // Run the original command using a shell function so the test needs no wait.
    const probe = run("sleep() { printf probed; }\nfor i in 1; do sleep 30; done");
    assert.equal(probe.code, 0);
    assert.equal(probe.stdout, "probed");
    assert.match(probe.stderr, /foreground sleep.*status probe/);
    for (const command of ["sleep 0.5m && true", "/usr/bin/sleep 40", "sleep 1h"]) {
        assert.match(withShellPolicy({ command }).command, /foreground sleep/);
    }
    for (const command of ["sleep 29", "sleep 300 & wait", "echo 'sleep 60'", "cat <<EOF\nsleep 60\nEOF", "true # sleep 90"]) {
        assert.equal(withShellPolicy({ command }).command, command);
    }
});

test("managed Bash syntax preflight includes Qwen4 and never executes input", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-bash-n-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const marker = join(dir, "ran");
    const qwen4 = { provider: "qwen4-r9700", api: "openai-completions", id: "qwen4-35b-a3b-uncensored", baseUrl: "http://127.0.0.1:18084/v1" };
    const qwen38 = { provider: "qwen-r9700", api: "openai-completions", id: "checkpoint" };
    for (const model of [qwen4, qwen38]) {
        assert.match(managedShellSyntaxError(`touch '${marker}'\nif true; then`, model), /invalid shell syntax/);
        assert.match(managedShellSyntaxError("cat <<'EOF'\nunfinished", model, "/usr/bin/bash"), /unfinished heredoc/);
        assert.equal(managedShellSyntaxError(`touch '${marker}'\ncat <<'END'\ndata\nEND`, model), undefined);
    }
    assert.equal(existsSync(marker), false);
    assert.equal(managedShellSyntaxError("if true; then", { ...qwen4, provider: "external" }), undefined);
    assert.equal(managedShellSyntaxError("if true; then", qwen4, "/usr/bin/fish"), undefined);
});

test("an empty successful compound pipeline gets an advisory with its original exit status", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-empty-pipeline-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const execute = async (command, prefix = "") => {
        const context = withSearchWrappers(withShellPolicy({ command: prefix + command, env: process.env, cwd }, "/bin/bash"), "/bin/bash");
        const result = await executeLinuxShell(context, "/bin/bash", { command });
        assert.deepEqual(result.details.shellExit, { code: 0, outcome: "exited" });
        return result.content[0].text;
    };
    for (const command of [
        "false | cat; true",
        "false | cat; true | cat",
        "false | cat || true",
        "false | cat <<'END' >/dev/null\narbitrary ' data\nEND\ntrue",
        "cat <<-'END' >/dev/null\n\tdata | as text\n\tEND\nfalse | cat; true",
    ]) assert.match(await execute(command), /upstream stage statuses/);
    for (const command of [
        "mkdir -p created", "true | cat", "true || false", "(( 2 | 1 ))",
        "case x in x|y) true ;; esac", "[[ x =~ x|y ]]",
        "printf '%s' 'a | b' >/dev/null", 'printf "%s" "another | literal" >/dev/null',
        "cat <<'END' >/dev/null\nfalse | cat\nEND",
    ]) assert.equal(await execute(command, "printf '' | cat\n"), "(no output)");
    assert.equal(await execute("false | cat; printf ok"), "ok");
});
