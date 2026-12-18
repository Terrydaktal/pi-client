import nodeTest from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import qwenToolOutputCondense from "../integrations/pi/qwen-tool-output-condense.mjs";
import {
  TOOL_COPY_WINDOWS_FILE,
  TOOL_RUN_WINDOWS_COMMAND,
  WINDOWS_SSH_REDIRECT_REASON,
  isWindowsSshShellCommand,
} from "../integrations/pi/qwen-windows-ssh-policy.mjs";
import {
  executeWindowsCommand as runWindowsCommand,
  executeWindowsCopy,
  formatWindowsCommandCall,
  formatWindowsCopyCall,
  installWindowsSsh,
  windowsSshTransport,
} from "../integrations/pi/qwen-windows-ssh.mjs";
const {
  WINDOWS_BULK_KILL_SHELL_ERROR,
  WINDOWS_CMD_SUBSHELL_ERROR,
  WINDOWS_LONG_SLEEP_ERROR,
  buildBackgroundWrapper,
  buildCleanupScript,
  buildDesktopWrapper,
  buildHeadlessWrapper,
  buildScpArgs,
  buildSshArgs,
  defaultSpawnProcess,
  encodePowerShellCommand,
  formatTimeoutDiagnosis,
  hasLongWindowsSleep,
  isBulkKillSshShell,
  isCmdSubshellUsage,
  isWindowsLocalPathError,
  normalizeWindowsScpPath,
  parseCleanupReport,
  psSingleQuote,
  resolveIdleTimeoutSeconds,
} = windowsSshTransport ?? {};

const test = windowsSshTransport ? nodeTest : nodeTest.skip;

const PI_ROOT = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");

const fixtureShell = async () => ({ executable: "powershell.exe", version: "5.1.0" });

function executeWindowsCommand(params, options = {}) {
  const spawn = options.spawnProcess;
  return runWindowsCommand(params, {
    ...options,
    resolveShell: fixtureShell,
    ...(spawn ? { spawnProcess: async (command, args, settings) => {
      const result = await spawn(command, args, settings);
      if (command === "ssh" && result.outcome === "exited" && result.exitCode === 0 && !params.job_action &&
          params.mode !== "background" && params.mode !== "daemon") {
        const line = args.at(-1);
        const encoded = / -EncodedCommand (\S+)$/.exec(line)?.[1];
        const runId = encoded
          ? /\x1ePI_EXIT_([^=]+)=/.exec(Buffer.from(encoded, "base64").toString("utf16le"))?.[1]
          : /\\wrap-([a-z0-9-]+)\.ps1\b/.exec(line)?.[1];
        if (runId) settings.onData?.(Buffer.from(`\x1ePI_EXIT_${runId}=0\x1f`), "stderr");
      }
      return result;
    } } : {}),
  });
}

function assertDuration(value) {
  assert.ok(Number.isFinite(value) && value >= 0, `expected a nonnegative duration, received ${value}`);
}

test("argument builders preserve spaces without shell quoting and enforce Windows CLI limits", () => {
  assert.equal(psSingleQuote("C:\\Diane's Files"), "'C:\\Diane''s Files'");
  assert.equal(normalizeWindowsScpPath("C:\\Example Files\\Demo\\a.ps1"), "C:/Example Files/Demo/a.ps1");

  const sshArgs = buildSshArgs({
    host: "192.0.2.10",
    user: "alex example",
    port: 2222,
    controlPath: "/tmp/pi-winssh/c-1234",
    remoteCommand: "powershell.exe -EncodedCommand ABC",
  });
  assert.ok(sshArgs.includes("-n"));
  assert.ok(sshArgs.includes("BatchMode=yes"));
  assert.ok(sshArgs.includes("LogLevel=ERROR"));
  assert.equal(sshArgs[sshArgs.indexOf("-l") + 1], "alex example");
  assert.equal(sshArgs[sshArgs.indexOf("-p") + 1], "2222");
  assert.deepEqual(sshArgs.slice(-3), ["--", "192.0.2.10", "powershell.exe -EncodedCommand ABC"]);

  const scpArgs = buildScpArgs({
    host: "192.0.2.10",
    user: "alex example",
    port: 2222,
    controlPath: "/tmp/pi-winssh/c-1234",
    direction: "upload",
    localPath: "/tmp/screen.png",
    remotePath: "C:\\Example Files\\Demo\\screen.png",
    recursive: true,
  });
  assert.ok(scpArgs.includes('User="alex example"'));
  assert.equal(scpArgs[scpArgs.indexOf("-P") + 1], "2222");
  assert.ok(scpArgs.includes("-r"));
  assert.deepEqual(scpArgs.slice(-3), ["--", "/tmp/screen.png", "192.0.2.10:C:/Example Files/Demo/screen.png"]);

  const headlessWrapper = buildHeadlessWrapper({ runId: "pi-abcdef123456", script: "Get-Date" });
  assert.ok(headlessWrapper.includes("$PSDefaultParameterValues['Out-String:Width']=4096"));
  assert.ok(headlessWrapper.includes("[IO.File]::WriteAllText($f,'Get-Date\n;"));
  assert.ok(headlessWrapper.includes("Get-Job -EA 0"));
  assert.ok(headlessWrapper.includes("spawned child process(es) still running after script exit"));
  const headlessEncoded = encodePowerShellCommand(headlessWrapper);
  const cleanupEncoded = encodePowerShellCommand(buildCleanupScript({ runId: "pi-abcdef123456", wrapRemotePath: "C:\\Temp\\pi\\wrap-pi-abcdef123456.ps1" }));
  assert.ok(headlessEncoded.length < 7800, `headless wrapper too long: ${headlessEncoded.length}`);
  assert.ok(cleanupEncoded.length < 7500, `cleanup wrapper too long: ${cleanupEncoded.length}`);

  const desktopWrapper = buildDesktopWrapper({ runId: "pi-abcdef123456", script: "Get-Date" });
  assert.ok(desktopWrapper.includes("$PSDefaultParameterValues['Out-String:Width'] = 4096"));
  assert.ok(desktopWrapper.includes("__piDrain"));
  assert.ok(desktopWrapper.includes("[System.IO.FileShare]::ReadWrite"));
});

test("executeWindowsCommand runs a 541-character headless script inline and strips ANSI/NUL noise", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-test-"));
  try {
    const calls = [];
    const spawnProcess = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      opts.onData?.(Buffer.from("\x1b[32mhello\x00 world\x1b[0m\r\n"), "stdout");
      opts.onData?.(Buffer.from("minor warning\r\n"), "stderr");
      return { exitCode: 0, exitSignal: undefined, outcome: "exited" };
    };

    const head = "Write-Output 'café''s 😀'\r\n# ";
    const script = head + "x".repeat(541 - head.length);
    const result = await executeWindowsCommand(
      { host: "winbox", script, cwd: "C:\\O'Brien Files" },
      { spawnProcess, controlBaseDir: dir, makeRunId: () => "pi-abcdef123456" },
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "ssh");
    assert.ok(calls[0].args.at(-1).startsWith("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand "));
    const payload = calls[0].args.at(-1).split(" ").at(-1);
    const wrapper = Buffer.from(payload, "base64").toString("utf16le");
    assert.ok(wrapper.includes(`[IO.File]::WriteAllText($f,${psSingleQuote(script).slice(0, -1)}\n;`));
    assert.ok(wrapper.includes("$c='C:\\O''Brien Files'"));
    assert.equal(result.content[0].text, "[stdout]\nhello world\n[stderr]\nminor warning\n");
    assert.equal(result.details.shellExit.code, 0);
    assert.equal(result.details.windowsSsh.mode, "headless");
    const { transport } = result.details.windowsSsh;
    assert.equal(transport.kind, "inline");
    assert.equal(transport.encodedCommandChars, payload.length);
    assert.ok(calls[0].args.at(-1).length <= 8000);
    assertDuration(transport.executionMs);
    assert.equal(transport.mkdirMs, undefined);
    assert.equal(transport.uploadMs, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executeWindowsCommand stages large scripts and desktop mode via scp and runs -File", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-stage-"));
  try {
    for (const scenario of [
      { label: "large headless", params: { host: "winbox", script: "Write-Output '" + "x".repeat(3000) + "'" } },
      { label: "desktop mode", params: { host: "winbox", script: "Get-Process", mode: "desktop" } },
      { label: "background mode", params: { host: "winbox", script: "Start-Sleep -Seconds 60; Write-Output ok", mode: "background" } },
    ]) {
      const calls = [];
      const stagedContents = [];
      const spawnProcess = async (cmd, args, opts) => {
        calls.push({ cmd, args });
        if (cmd === "ssh" && args.at(-1).includes("-File ")) {
          opts.onData?.(Buffer.from(`ok:${scenario.label}\n`), "stdout");
        }
        return { exitCode: 0, exitSignal: undefined, outcome: "exited" };
      };
      const writeTempFile = async (_path, content) => { stagedContents.push(content); };
      const unlinkTempFile = async () => {};

      const res = await executeWindowsCommand(scenario.params, {
        spawnProcess,
        writeTempFile,
        unlinkTempFile,
        controlBaseDir: dir,
        makeRunId: () => "pi-stage1",
      });
      assert.equal(calls.length, 3, `${scenario.label}: expected mkdir + scp + run`);
      assert.equal(calls[0].cmd, "ssh");
      assert.equal(calls[1].cmd, "scp");
      assert.equal(calls[2].cmd, "ssh");
      assert.equal(
        calls[2].args.at(-1),
        "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\Temp\\pi\\wrap-pi-stage1.ps1",
      );
      assert.equal(stagedContents.length, 1);
      assert.ok(stagedContents[0].includes("Remove-Item -LiteralPath $PSCommandPath"));
      if (scenario.label === "desktop mode") {
        assert.ok(stagedContents[0].includes("Register-ScheduledTask"));
        assert.ok(stagedContents[0].includes("LogonType Interactive"));
      }
      if (scenario.label === "background mode") {
        assert.ok(stagedContents[0].includes("bg-pi-stage1.ps1"));
        assert.match(stagedContents[0], /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
        assert.ok(stagedContents[0].includes("bg-pi-stage1.out"));
        assert.ok(stagedContents[0].includes("bg-pi-stage1.rc"));
      }
      assert.match(res.content[0].text, new RegExp(`ok:${scenario.label}`));
      const { transport } = res.details.windowsSsh;
      assert.equal(transport.kind, "staged");
      if (scenario.params.mode === "desktop" || scenario.params.mode === "background") {
        assert.equal(transport.encodedCommandChars, undefined);
      } else {
        assert.ok(transport.encodedCommandChars > 8000);
      }
      for (const key of ["mkdirMs", "uploadMs", "executionMs"]) assertDuration(transport[key]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executeWindowsCommand stages headless scripts after the full command-line limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-limit-"));
  try {
    const runId = "pi-abcdef123456";
    const prefix = "Write-Output 'ok'\n# ";
    const wrapperLength = buildHeadlessWrapper({ runId, script: prefix }).length;
    const launcher = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ";
    const encodedLimit = Math.floor((8000 - launcher.length) / 4) * 4;
    // Every four Base64 characters can encode up to three bytes of the UTF-16LE wrapper.
    const maxWrapperLength = Math.floor(encodedLimit * 3 / 8);
    const atLimit = prefix + "x".repeat(maxWrapperLength - wrapperLength);
    for (const [script, expectedCount, expectedCalls] of [
      [atLimit, encodedLimit, ["ssh"]],
      [atLimit + "x", encodedLimit + 4, ["ssh", "scp", "ssh"]],
    ]) {
      const calls = [];
      const spawnProcess = async (command) => {
        calls.push(command);
        return { exitCode: 0, outcome: "exited" };
      };
      const result = await executeWindowsCommand({ host: "winbox", script }, {
        spawnProcess, controlBaseDir: dir, makeRunId: () => runId,
        writeTempFile: async () => {}, unlinkTempFile: async () => {},
      });
      assert.equal(result.details.windowsSsh.transport.encodedCommandChars, expectedCount);
      assert.deepEqual(calls, expectedCalls);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executeWindowsCommand records attempted transport phases when staging fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-stage-error-"));
  try {
    for (const [failedCommand, errorMessage] of [
      ["ssh", /Failed to prepare remote staging directory/],
      ["scp", /Failed to stage remote script/],
    ]) {
      const spawnProcess = async (command) => ({ exitCode: command === failedCommand ? 1 : 0, outcome: "exited" });
      await assert.rejects(
        () => executeWindowsCommand({ host: "winbox", script: "Get-Date", mode: "desktop" }, {
          spawnProcess, controlBaseDir: dir, writeTempFile: async () => {}, unlinkTempFile: async () => {},
        }),
        (error) => {
          assert.match(error.message, errorMessage);
          const { transport } = error.shellResultDetails.windowsSsh;
          assert.equal(transport.kind, "staged");
          assertDuration(transport.mkdirMs);
          if (failedCommand === "scp") assertDuration(transport.uploadMs);
          else assert.equal(transport.uploadMs, undefined);
          assert.equal(transport.executionMs, undefined);
          return true;
        },
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executeWindowsCommand runs remote cleanup and surfaces modal dialog diagnosis on idle timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-timeout-"));
  try {
    const calls = [];
    const spawnProcess = async (cmd, args, opts) => {
      calls.push({ cmd, args });
      if (calls.length === 1) {
        return { exitCode: null, exitSignal: "SIGTERM", outcome: "idle_timeout" };
      }
      const report = {
        rootPid: 1000,
        processes: [
          { pid: 1000, isRoot: true, name: "powershell.exe", cpu: 0.1, windowTitle: "", description: "PowerShell", commandLine: "powershell.exe ..." },
          {
            pid: 5992,
            isRoot: false,
            name: "odt.exe",
            cpu: 0,
            windowTitle: "Microsoft Office 2016 Click-to-Run Administrator Tool",
            description: "Office Deployment Tool",
            commandLine: '"C:\\Temp\\pi\\odt.exe" /configure xml',
          },
        ],
      };
      opts.onData?.(Buffer.from(`__PI_WIN_CLEANUP_JSON_START__\n${JSON.stringify(report)}\n__PI_WIN_CLEANUP_JSON_END__\n`), "stdout");
      return { exitCode: 0, exitSignal: undefined, outcome: "exited" };
    };

    await assert.rejects(
      () => executeWindowsCommand(
        { host: "192.0.2.10", user: "alex example", script: "& C:\\Temp\\pi\\odt.exe /configure xml", idle_timeout: 15 },
        { spawnProcess, controlBaseDir: dir, makeRunId: () => "pi-hang01" },
      ),
      (err) => {
        assert.match(err.message, /Remote cleanup terminated 2 process\(es\)/);
        assert.match(err.message, /odt\.exe \(PID 5992\) cpu=0s/);
        assert.match(err.message, /Microsoft Office 2016 Click-to-Run Administrator Tool/);
        assert.match(err.message, /Hint: Remote process appears blocked on a hidden GUI dialog/);
        assert.match(err.message, /timed out after 15 seconds without output/);
        assert.equal(err.shellResultDetails.shellExit.timeoutKind, "idle");
        const { transport } = err.shellResultDetails.windowsSsh;
        assertDuration(transport.executionMs);
        assertDuration(transport.cleanupMs);
        return true;
      },
    );
    assert.equal(calls.length, 2, "expected execution call followed by cleanup call");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executeWindowsCommand validates dangerous inputs and distinguishes SSH exit 255", async () => {
  await assert.rejects(() => executeWindowsCommand({ host: "-oProxyCommand=evil", script: "1" }), /must not start with '-'/);
  await assert.rejects(() => executeWindowsCommand({ host: "winbox", user: 'bad"user', script: "1" }), /double quotes/);
  await assert.rejects(() => executeWindowsCommand({ host: "winbox" }), /exactly one of 'script' or 'script_file'/);
  await assert.rejects(() => executeWindowsCommand({ host: "winbox", script: "1", script_file: "a.ps1" }), /exactly one of 'script' or 'script_file'/);

  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-err-"));
  try {
    const spawnProcess = async () => ({ exitCode: 255, exitSignal: undefined, outcome: "exited" });
    await assert.rejects(
      () => executeWindowsCommand({ host: "192.0.2.10", script: "1" }, { spawnProcess, controlBaseDir: dir }),
      /Note: 'user' was omitted/,
    );
    await assert.rejects(
      () => executeWindowsCommand({ host: "192.0.2.10", user: "alex example", script: "1" }, { spawnProcess, controlBaseDir: dir }),
      /SSH transport failed \(exit code 255 — check host reachability/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session hostDefaults remembers last working user and port per host when omitted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-remember-"));
  try {
    const hostDefaults = new Map();
    const seenArgs = [];
    const spawnProcess = async (cmd, args, opts) => {
      seenArgs.push({ cmd, args });
      opts.onData?.(Buffer.from("ok\n"), "stdout");
      return { exitCode: 0, exitSignal: undefined, outcome: "exited" };
    };

    await executeWindowsCommand(
      { host: "192.0.2.10", user: "alex example", port: 2222, script: "Write-Output ok" },
      { spawnProcess, controlBaseDir: dir, hostDefaults },
    );
    const second = await executeWindowsCommand(
      { host: "192.0.2.10", script: "Write-Output ok" },
      { spawnProcess, controlBaseDir: dir, hostDefaults },
    );
    assert.equal(second.details.windowsSsh.user, "alex example");
    assert.equal(second.details.windowsSsh.reusedUser, true);
    assert.equal(seenArgs[1].args[seenArgs[1].args.indexOf("-l") + 1], "alex example");
    assert.equal(seenArgs[1].args[seenArgs[1].args.indexOf("-p") + 1], "2222");

    // Different host does NOT inherit 192.0.2.10's user.
    await executeWindowsCommand(
      { host: "192.0.2.11", script: "Write-Output ok" },
      { spawnProcess, controlBaseDir: dir, hostDefaults },
    );
    assert.equal(seenArgs[2].args.includes("-l"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a resumed Pi chat restores the working Windows user before background staging", {
  skip: !existsSync(join(PI_ROOT, "pi-coding-agent/dist/core/sdk.js")),
}, async (t) => {
  const sdk = join(PI_ROOT, "pi-coding-agent/dist/core/sdk.js");
  const { Type } = await import(pathToFileURL(createRequire(sdk).resolve("typebox")).href);
  const { SessionManager } = await import(pathToFileURL(join(PI_ROOT, "pi-coding-agent/dist/core/session-manager.js")).href);
  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saved = SessionManager.create(dir, dir);
  const host = "fixture.invalid";
  const user = "example user";
  const port = 2222;
  for (const [id, account, code, sshCode] of [
    ["legacy", "earlier user", 0],
    ["working", user, 255, 0],
    ["denied", "wrong user", 255, 255],
  ]) {
    const savedName = id === "legacy" ? "run_windows_command" : TOOL_RUN_WINDOWS_COMMAND;
    saved.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id, name: savedName,
        arguments: { host, user: account, port, script: "Get-Date" } }],
      timestamp: Date.now(),
    });
    saved.appendMessage({
      role: "toolResult", toolCallId: id, toolName: savedName,
      isError: code !== 0, content: [], timestamp: Date.now(),
      details: {
        windowsSsh: { host, user: account, ...(sshCode === undefined ? {} : { sshExit: { code: sshCode, outcome: "exited" } }) },
        shellExit: { code, outcome: "exited" },
      },
    });
  }
  const sessionManager = SessionManager.open(saved.getSessionFile());
  const tools = new Map();
  const calls = [];
  installWindowsSsh({ registerTool: (tool) => tools.set(tool.name, tool) }, {
    Type,
    controlBaseDir: dir,
    resolveShell: fixtureShell,
    spawnProcess: async (command, args, { onData }) => {
      calls.push(command);
      if (command === "scp") {
        assert.ok(args.includes(`User="${user}"`));
        assert.equal(args[args.indexOf("-P") + 1], String(port));
      } else {
        assert.ok(args.includes("-l"));
        assert.equal(args[args.indexOf("-l") + 1], user);
        assert.equal(args[args.indexOf("-p") + 1], String(port));
        if (args.at(-1).includes("-File")) {
          onData(Buffer.from('__PI_WINDOWS_JOB__{"status":"running","exit_code":null}\n'), "stdout");
        }
      }
      return { exitCode: 0, outcome: "exited" };
    },
  });
  assert.equal(tools.has("run_windows_command"), false);
  const tool = tools.get("run_remote_windows_command");
  const launched = await tool.execute("background", { host, mode: "background", script: "Get-Date" },
    undefined, undefined, { cwd: dir, sessionManager });
  assert.deepEqual(calls, ["ssh", "scp", "ssh"]);
  assert.equal(launched.details.windowsSsh.user, user);
  assert.equal(launched.details.windowsSsh.reusedUser, true);
  assert.equal(launched.details.status, "running");
});

test("resolveIdleTimeoutSeconds caps auto-derived idle timeout at 90s unless idle_timeout is explicit", () => {
  assert.equal(resolveIdleTimeoutSeconds(undefined, undefined), 30);
  assert.equal(resolveIdleTimeoutSeconds(60, undefined), 60);
  assert.equal(resolveIdleTimeoutSeconds(180, undefined), 90);
  assert.equal(resolveIdleTimeoutSeconds(300, undefined), 90);
  assert.equal(resolveIdleTimeoutSeconds(180, 150), 150);
  assert.equal(resolveIdleTimeoutSeconds(180, 25), 25);
  assert.equal(resolveIdleTimeoutSeconds(0, undefined), 30);
  assert.equal(resolveIdleTimeoutSeconds(180, 0), 0);
});

test("formatTimeoutDiagnosis flags stalled Session-0 installers with 0.33s CPU over 300s", () => {
  const report = {
    rootPid: 1000,
    processes: [
      { pid: 1000, isRoot: true, name: "powershell.exe", cpu: 0.1, windowTitle: "", description: "", commandLine: "" },
      { pid: 10260, isRoot: false, name: "setup.exe", cpu: 0.33, windowTitle: "", description: "Microsoft 365 and Office", commandLine: "setup.exe RELAUNCHED /configure C:\\KMS\\odt-normal.xml" },
      { pid: 11412, isRoot: false, name: "conhost.exe", cpu: 0.02, windowTitle: "", description: "Console Window Host", commandLine: "conhost.exe 0x4" },
    ],
  };
  const diag = formatTimeoutDiagnosis(report, { hadOutput: false, elapsedSeconds: 300 });
  assert.match(diag, /Hint: Remote process appears blocked on a hidden GUI dialog/);

  const activeBuild = {
    rootPid: 1000,
    processes: [
      { pid: 1000, isRoot: true, name: "powershell.exe", cpu: 0.1, windowTitle: "", description: "", commandLine: "" },
      { pid: 2000, isRoot: false, name: "cl.exe", cpu: 45.2, windowTitle: "", description: "", commandLine: "cl.exe" },
    ],
  };
  const busyDiag = formatTimeoutDiagnosis(activeBuild, { hadOutput: false, elapsedSeconds: 60 });
  assert.doesNotMatch(busyDiag, /Hint: Remote process appears blocked/);

  // Even when an earlier command printed output (hadOutput: true), a long quiet period with
  // negligible CPU (e.g. entry 2339 cscript.exe at 0.05s CPU after earlier output) triggers the hint.
  const lateHang = {
    rootPid: 1000,
    processes: [
      { pid: 1000, isRoot: true, name: "powershell.exe", cpu: 0.1, windowTitle: "", description: "", commandLine: "" },
      { pid: 10396, isRoot: false, name: "cscript.exe", cpu: 0.05, windowTitle: "", description: "Console Based Script Host", commandLine: "cscript.exe //nologo OSPP.VBS /vlsact" },
    ],
  };
  const lateDiag = formatTimeoutDiagnosis(lateHang, { hadOutput: true, elapsedSeconds: 120, idleSeconds: 105 });
  assert.match(lateDiag, /Hint: Remote process appears blocked on a hidden GUI dialog/);
});

test("hasLongWindowsSleep and isBulkKillSshShell reject blind sleeps and SSH-killing cmd kills before spawning ssh", async () => {
  assert.equal(hasLongWindowsSleep("Start-Sleep -Seconds 50\nGet-Process"), true);
  assert.equal(hasLongWindowsSleep("Start-Sleep 45"), true);
  assert.equal(hasLongWindowsSleep("sleep -s 30"), true);
  assert.equal(hasLongWindowsSleep("Start-Sleep -Milliseconds 35000"), true);
  assert.equal(hasLongWindowsSleep("timeout /t 60 /nobreak"), true);
  assert.equal(hasLongWindowsSleep("[System.Threading.Thread]::Sleep(40000)"), true);
  assert.equal(hasLongWindowsSleep("for ($i=0;$i -lt 10;$i++) { Start-Sleep -Seconds 2 }"), false);
  assert.equal(hasLongWindowsSleep("Get-Process setup"), false);

  assert.equal(isBulkKillSshShell("Get-Process cmd -EA 0 | Where-Object { $_.CPU -lt 1 } | Stop-Process -Force"), true);
  assert.equal(isBulkKillSshShell("Stop-Process -Name cmd -Force"), true);
  assert.equal(isBulkKillSshShell("taskkill /f /im cmd.exe"), true);
  assert.equal(isBulkKillSshShell("Stop-Process -Id 5992 -Force"), false);
  assert.equal(isBulkKillSshShell("Get-Process setup | Stop-Process -Force"), false);

  assert.equal(isCmdSubshellUsage('cmd /c "dir C:\\KMS & echo done"'), true);
  assert.equal(isCmdSubshellUsage('cmd.exe /c "whoami"'), true);
  assert.equal(isCmdSubshellUsage('& "C:\\Windows\\System32\\cmd.exe" /k echo hi'), true);
  assert.equal(isCmdSubshellUsage('# comment mentioning cmd /c is fine\n& "C:\\KMS\\Activate.cmd" /e'), false);
  assert.equal(isCmdSubshellUsage('& "C:\\Example Files\\Demo\\tool.exe" /configure xml'), false);

  let spawned = 0;
  const spawnProcess = async () => { spawned++; return { exitCode: 0, outcome: "exited" }; };
  await assert.rejects(
    () => executeWindowsCommand({ host: "192.0.2.10", user: "alex example", script: "Start-Sleep -Seconds 55\nWrite-Output done" }, { spawnProcess }),
    (err) => err.message === WINDOWS_LONG_SLEEP_ERROR,
  );
  await assert.rejects(
    () => executeWindowsCommand({ host: "192.0.2.10", user: "alex example", script: "Get-Process cmd | Stop-Process -Force" }, { spawnProcess }),
    (err) => err.message === WINDOWS_BULK_KILL_SHELL_ERROR,
  );
  await assert.rejects(
    () => executeWindowsCommand({ host: "192.0.2.10", user: "alex example", script: 'cmd /c "dir C:\\KMS & echo hi"' }, { spawnProcess }),
    (err) => err.message === WINDOWS_CMD_SUBSHELL_ERROR,
  );
  assert.equal(spawned, 0, "blocked scripts must not spawn ssh");

  // The runner executes a separately scoped script and preserves Unicode and explicit exit codes.
  const bgWrap = buildBackgroundWrapper({ runId: "pi-bg1", script: "Write-Output hi" });
  assert.ok(bgWrap.includes("bg-pi-bg1.out"));
  const b64Match = bgWrap.match(/FromBase64String\('([^']+)'\)/);
  assert.ok(b64Match, "expected base64 inner runner");
  const decodedInner = Buffer.from(b64Match[1], "base64").toString("utf8");
  assert.ok(decodedInner.includes(Buffer.from("\uFEFFWrite-Output hi", "utf8").toString("base64")));
  assert.ok(decodedInner.includes("StreamWriter"));
});

test("defaultSpawnProcess does not deadlock when a detached setsid process keeps stdout open", {
  skip: process.platform === "win32",
  timeout: 10000,
}, async () => {
  // Case 1: direct child exits quickly while a detached setsid sleeper holds stdout open (simulates ssh [mux] FD inheritance).
  let sleeperPid;
  const out1 = [];
  const start1 = Date.now();
  const res1 = await defaultSpawnProcess("/bin/bash", [
    "-c",
    'setsid sh -c "sleep 15" & sp=$!; echo "PID=$sp"; echo "DONE"',
  ], {
    timeoutSeconds: 5,
    idleTimeoutSeconds: 5,
    onData: (chunk, stream) => {
      if (stream === "stdout") out1.push(chunk.toString("utf8"));
    },
  });
  const elapsed1 = Date.now() - start1;
  const text1 = out1.join("");
  const match1 = text1.match(/PID=(\d+)/);
  if (match1) sleeperPid = Number(match1[1]);
  try {
    assert.equal(res1.outcome, "exited");
    assert.equal(res1.exitCode, 0);
    assert.ok(text1.includes("DONE"));
    assert.ok(elapsed1 < 2000, `exited child should not wait for detached FD holder, took ${elapsed1}ms`);
  } finally {
    if (sleeperPid) { try { process.kill(-sleeperPid, "SIGKILL"); } catch {} }
  }

  // Case 2: direct child hangs AND a detached setsid grandchild holds stdout open; idle_timeout must still settle promptly.
  let sleeperPid2;
  const out2 = [];
  const start2 = Date.now();
  const res2 = await defaultSpawnProcess("/bin/bash", [
    "-c",
    'setsid sh -c "sleep 15" & echo "PID=$!"; sleep 15',
  ], {
    timeoutSeconds: 5,
    idleTimeoutSeconds: 0.25,
    onData: (chunk, stream) => {
      if (stream === "stdout") out2.push(chunk.toString("utf8"));
    },
  });
  const elapsed2 = Date.now() - start2;
  const match2 = out2.join("").match(/PID=(\d+)/);
  if (match2) sleeperPid2 = Number(match2[1]);
  try {
    assert.equal(res2.outcome, "idle_timeout");
    assert.ok(elapsed2 < 2500, `idle_timeout deadlocked on detached FD holder, took ${elapsed2}ms`);
  } finally {
    if (sleeperPid2) { try { process.kill(-sleeperPid2, "SIGKILL"); } catch {} }
  }
});

test("formatWindowsCommandCall and formatWindowsCopyCall format clean TUI call headers", () => {
  const cmdDisplay = formatWindowsCommandCall({
    host: "192.0.2.10",
    user: "alex example",
    mode: "desktop",
    timeout: 180,
    script: "Write-Output 1\nWrite-Output 2",
  });
  assert.match(cmdDisplay, /^win> alex example@192\.0\.2\.10 \(desktop, timeout 180s\)\n  Write-Output 1\n  Write-Output 2$/);

  const copyDisplay = formatWindowsCopyCall({
    host: "192.0.2.10",
    user: "alex example",
    direction: "upload",
    local_path: "/tmp/a.ps1",
    remote_path: "C:\\Temp\\pi\\a.ps1",
  });
  assert.equal(copyDisplay, "win-cp> upload /tmp/a.ps1 -> alex example@192.0.2.10:C:/Temp/pi/a.ps1");
});

test("executeWindowsCopy uploads and downloads safely and validates local paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-wincp-test-"));
  try {
    const file = join(dir, "sample.bin");
    await writeFile(file, Buffer.from([0, 1, 2, 3, 4]));
    const calls = [];
    const spawnProcess = async (cmd, args) => {
      calls.push({ cmd, args });
      return { exitCode: 0, exitSignal: undefined, outcome: "exited" };
    };

    const up = await executeWindowsCopy(
      { host: "192.0.2.10", user: "alex example", direction: "upload", local_path: "sample.bin", remote_path: "C:\\Temp\\pi\\sample.bin" },
      { cwd: dir, spawnProcess, controlBaseDir: dir },
    );
    assert.equal(calls[0].cmd, "scp");
    assert.deepEqual(calls[0].args.slice(-3), ["--", file, "192.0.2.10:C:/Temp/pi/sample.bin"]);
    assert.match(up.content[0].text, /5 bytes/);

    await assert.rejects(
      () => executeWindowsCopy(
        { host: "192.0.2.10", direction: "upload", local_path: dir, remote_path: "C:\\Temp\\pi" },
        { cwd: dir, spawnProcess, controlBaseDir: dir },
      ),
      /recursive: true/,
    );
    assert.equal(isWindowsLocalPathError("C:\\KMS\\screen3.png", "linux"), true);
    assert.equal(isWindowsLocalPathError("\\\\server\\share\\a.txt", "linux"), true);
    assert.equal(isWindowsLocalPathError("/tmp/screen3.png", "linux"), false);
    await assert.rejects(
      () => executeWindowsCopy(
        { host: "192.0.2.10", direction: "download", local_path: "C:\\KMS\\screen3.png", remote_path: "C:\\KMS\\screen3.png" },
        { cwd: dir, spawnProcess, controlBaseDir: dir },
      ),
      /local_path looks like a Windows path/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseCleanupReport handles single-object JSON from Windows PowerShell ConvertTo-Json", () => {
  const single = { rootPid: 10, processes: { pid: 10, isRoot: true, name: "powershell.exe", cpu: 0.2, windowTitle: "", description: "", commandLine: "" } };
  const parsed = parseCleanupReport(`noise\n__PI_WIN_CLEANUP_JSON_START__\n${JSON.stringify(single)}\n__PI_WIN_CLEANUP_JSON_END__\n`);
  assert.equal(parsed.processes.length, 1);
  assert.match(formatTimeoutDiagnosis(parsed, { hadOutput: true }), /terminated 1 process/);
});

nodeTest("Windows SSH redirect guard blocks Windows ssh/scp in run_shell_command without affecting Linux ssh", () => {
  assert.equal(
    isWindowsSshShellCommand("run_shell_command", { command: 'timeout 60 ssh -l "alex example" 192.0.2.10 \'powershell.exe -File "C:\\KMS\\a.ps1"\'' }),
    true,
  );
  assert.equal(
    isWindowsSshShellCommand("run_shell_command", { command: 'ssh winbox \'cmd /c dir C:\\Program Files\'' }),
    true,
  );
  assert.equal(
    isWindowsSshShellCommand("run_shell_command", { command: 'scp /tmp/a.ps1 "alex example"@192.0.2.10:"C:/Program Files/Pi Fixture/"' }),
    true,
  );
  assert.equal(isWindowsSshShellCommand("run_shell_command", { command: "ssh linuxbox 'ls -la /tmp && uname -a'" }), false);
  assert.equal(isWindowsSshShellCommand("run_shell_command", { command: "scp /tmp/a.tar.gz linuxbox:/tmp/" }), false);
  assert.equal(isWindowsSshShellCommand("run_shell_command", { command: "rg -n 'C:\\\\Program' ." }), false);

  let toolCallHandler;
  const mockPi = {
    on(event, fn) { if (event === "tool_call") toolCallHandler = fn; },
    getActiveTools: () => ["run_shell_command", TOOL_RUN_WINDOWS_COMMAND, TOOL_COPY_WINDOWS_FILE],
  };
  qwenToolOutputCondense(mockPi);
  assert.deepEqual(
    toolCallHandler({ toolName: "run_shell_command", input: { command: "ssh 192.0.2.10 'cmd /c whoami'" } }),
    { block: true, reason: WINDOWS_SSH_REDIRECT_REASON },
  );
  assert.equal(toolCallHandler({ toolName: "run_shell_command", input: { command: "ssh 192.0.2.12 'whoami'" } }), undefined);

  // If both Windows tools are explicitly inactive, do not block run_shell_command.
  mockPi.getActiveTools = () => ["run_shell_command"];
  assert.equal(toolCallHandler({ toolName: "run_shell_command", input: { command: "ssh 192.0.2.10 'cmd /c whoami'" } }), undefined);
});

nodeTest("installed Pi SDK activates Windows tools only when the transport is available", {
  skip: !existsSync(join(PI_ROOT, "pi-coding-agent/dist/core/sdk.js")),
  timeout: 20000,
}, async () => {
  const mod = (p) => import(pathToFileURL(join(PI_ROOT, p)).href);
  const { createAgentSession } = await mod("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await mod("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await mod("pi-coding-agent/dist/core/session-manager.js");
  const { DefaultResourceLoader } = await mod("pi-coding-agent/dist/core/resource-loader.js");
  const dir = await mkdtemp(join(tmpdir(), "pi-winssh-sdk-"));
  try {
    const settingsManager = SettingsManager.inMemory({
      defaultTools: ["read_file", "run_shell_command", TOOL_RUN_WINDOWS_COMMAND, TOOL_COPY_WINDOWS_FILE],
      compaction: { enabled: false },
      retry: { enabled: false },
    }, { projectTrusted: true });
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [
        resolve("integrations/pi/qwen-tool-output-condense.mjs"),
        resolve("integrations/pi/qwen-tool-names.ts"),
        resolve("integrations/pi/qwen-windows-ssh.ts"),
      ],
      systemPrompt: "Synthetic SDK test prompt.",
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(),
    });
    const active = session.getActiveToolNames();
    const expected = process.env.PI_WINDOWS_SSH_TOOLS_ROOT !== undefined || existsSync(join(process.env.PI_TOOLS_ROOT || join(homedir(), "Dev"), "pi-windows-tools"));
    assert.equal(Boolean(windowsSshTransport), expected);
    assert.equal(active.includes(TOOL_RUN_WINDOWS_COMMAND), expected);
    assert.equal(active.includes(TOOL_COPY_WINDOWS_FILE), expected);
    assert.ok(active.includes("run_shell_command"));
    await session.dispose?.();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a staged Windows command honors a pre-cancelled signal and the shared deadline", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-win-stage-deadline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const params = { host: "fixture.invalid", mode: "desktop", script: "Write-Output 1", timeout: 2 };
  const transports = [];
  const controller = new AbortController();
  const spawnProcess = async (command, args, options) => {
    transports.push({ command, args, options });
    controller.abort();
    return { outcome: "exited", exitCode: 0 };
  };
  await assert.rejects(executeWindowsCommand(params, { controlBaseDir: dir, spawnProcess, signal: AbortSignal.abort() }), /aborted/);
  assert.equal(transports.length, 0);
  await assert.rejects(executeWindowsCommand(params, { controlBaseDir: dir, spawnProcess, signal: controller.signal }), /aborted/);
  assert.equal(transports.length, 1);
  assert.equal(transports[0].options.signal, controller.signal);
  assert.ok(transports[0].options.timeoutSeconds <= 2);
  const staged = [];
  await executeWindowsCommand(params, { controlBaseDir: dir, spawnProcess: async (command, args, options) => {
    staged.push(options.timeoutSeconds);
    return { outcome: "exited", exitCode: 0 };
  } });
  assert.equal(staged.length, 3);
  assert.ok(staged[0] <= 2 && staged[1] <= staged[0] && staged[2] <= staged[1]);
  const enabled = buildDesktopWrapper({ runId: "fixture", script: "1", timeoutSeconds: 1.5 });
  const disabled = buildDesktopWrapper({ runId: "fixture", script: "1", timeoutSeconds: 0 });
  assert.match(enabled, /AddSeconds\(1\.5\)/);
  assert.doesNotMatch(disabled, /\$__deadline/);
});

test("sleep guidance ignores PowerShell comments and quoted help text", () => {
  for (const sample of [
    "# Start-Sleep 60\nWrite-Output hi", "Write-Output 'Start-Sleep 60'", 'Write-Output "Start-Sleep 30"',
    "<#\nStart-Sleep 30\n#>\nGet-Date", "@'\nStart-Sleep 30\n'@\nGet-Date",
  ]) assert.equal(hasLongWindowsSleep(sample), false, sample);
  assert.equal(hasLongWindowsSleep("'example'; Start-Sleep 30"), true);
});

test("interrupted single-file downloads leave the previous file intact and remove the staged file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-win-copy-atomic-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dest = join(dir, "result.bin");
  await writeFile(dest, "previous file");
  const params = { host: "fixture.invalid", direction: "download", remote_path: "C:/result.bin", local_path: dest };
  for (const outcome of ["aborted", "timeout", "exited"]) {
    const fulfilled = outcome === "exited";
    const call = executeWindowsCopy(params, { controlBaseDir: dir, spawnProcess: async (_command, args) => {
      assert.notEqual(args.at(-1), dest);
      await writeFile(args.at(-1), fulfilled ? "complete payload" : "partial");
      assert.equal(await readFile(dest, "utf8"), "previous file");
      return { outcome, exitCode: fulfilled ? 0 : null };
    } });
    if (fulfilled) await call;
    else await assert.rejects(call, /aborted|timed out/);
    assert.equal(await readFile(dest, "utf8"), fulfilled ? "complete payload" : "previous file");
    assert.equal((await readdir(dir)).filter((name) => name.startsWith(".pi-download-")).length, 0);
  }
});

test("Windows job controllers use a single SSH call with a resolved shell and bounded UTF-8 pages", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-win-job-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = { host: "fixture.invalid", job_id: "pi-0123456789ab" };
  const out = Buffer.from("abc🍀def"), err = Buffer.from("é!");
  const states = { status: "running", output: "completed", wait: "completed", cancel: "cancelled" };
  const transports = [];
  const options = { controlBaseDir: dir, spawnProcess: async (command, args, options) => {
    assert.equal(command, "ssh");
    const match = /-File C:\\Temp\\pi\\bg-pi-0123456789ab\.control\.ps1 (\w+) (\d+) (\d+) (\d+) (\d+)$/.exec(args.at(-1));
    assert.ok(match, args.at(-1));
    const [, action, outPos, errPos, maximum] = match;
    transports.push(action);
    const mkLog = (data, offset) => ({ length: data.length, data: action === "output" ?
      data.subarray(Number(offset), Number(offset) + Number(maximum)).toString("base64") : "" });
    options.onData(Buffer.from(JSON.stringify({ state: states[action], exit_code: states[action] === "completed" ? 0 : null,
      stdout: mkLog(out, outPos), stderr: mkLog(err, errPos) })), "stdout");
    return { outcome: "exited", exitCode: 0 };
  } };
  const call = (fields) => executeWindowsCommand({ ...base, ...fields }, options);
  const status = await call({ job_action: "status" });
  assert.equal(status.details.status, "running");
  assert.equal(status.details.stdout_bytes, 10);
  const first = await call({ job_action: "output", max_bytes: 4 });
  assert.equal(first.details.next_stdout_offset, 3);
  assert.equal(first.details.next_stderr_offset, 3);
  assert.match(first.content[0].text, /\[stdout\]\nabc/);
  const next = await call({ job_action: "output", max_bytes: 4, stdout_offset: 3, stderr_offset: 3 });
  assert.equal(next.details.next_stdout_offset, 7);
  assert.match(next.content[0].text, /🍀/);
  assert.equal((await call({ job_action: "wait", wait_timeout: 1 })).details.exit_code, 0);
  assert.equal((await call({ job_action: "cancel" })).details.status, "cancelled");
  for (const invalid of [{ job_action: "cancel", script: "1" }, { job_action: "output", stdout_offset: -1 },
    { job_action: "output", max_bytes: 1 }, { job_action: "status", job_id: "../../other" }]) {
    await assert.rejects(call(invalid));
  }
  assert.deepEqual(transports, ["status", "output", "output", "wait", "cancel"]);
});

test("generated job controller reads actual files and returns terminal states in PowerShell", {
  skip: !process.env.QWEN_TEST_PWSH,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-win-controller-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = join(dir, "bg-pi-0123456789ab");
  const wrapper = buildBackgroundWrapper({ runId: "pi-0123456789ab", script: "Write-Output 1" });
  const scripts = [...wrapper.matchAll(/FromBase64String\('([^']+)'\)/g)];
  assert.equal(scripts.length, 2);
  await writeFile(base + ".control.ps1", Buffer.from(scripts[1][1], "base64"));
  const call = (action, ...options) => {
    const result = spawnSync(process.env.QWEN_TEST_PWSH, ["-NoProfile", "-NonInteractive", "-File", base + ".control.ps1", action, ...options.map(String)],
      { encoding: "utf8", timeout: 6000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(call("wait", 0, 0, 8, 0).state, "starting");
  // The process exists but its start time does not match the recorded one.
  await writeFile(base + ".identity", `${process.pid},1`);
  assert.equal(call("cancel", 0, 0, 8, 0).state, "lost");
  await writeFile(base + ".cancelled", "cancelled");
  assert.equal(call("status", 0, 0, 8, 0).state, "cancelled");
  await writeFile(base + ".rc", "7");
  await writeFile(base + ".out", "hello world");
  await writeFile(base + ".err", "é!");
  const page = call("output", 3, 0, 4, 0);
  assert.equal(page.state, "failed");
  assert.equal(page.exit_code, 7);
  assert.equal(Buffer.from(page.stdout.data, "base64").toString("utf8"), "lo w");
  assert.equal(Buffer.from(page.stderr.data, "base64").toString("utf8"), "é!");
});

test("actual desktop and background runners persist explicit PowerShell exit codes and Unicode", {
  skip: !process.env.QWEN_TEST_PWSH,
}, async (t) => {
  for (const [kind, build, prefix] of [["desktop", buildDesktopWrapper, "ui"], ["background", buildBackgroundWrapper, "bg"]]) {
    const dir = await mkdtemp(join(tmpdir(), "pi-win-exit-code-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const runId = "pi-0123456789ab";
    const wrapper = build({ runId, script: "Write-Output 'é'; exit 7", cwd: dir, stageDir: dir });
    const runner = Buffer.from(wrapper.match(/FromBase64String\('([^']+)'\)/)[1], "base64")
      .toString("utf8").replaceAll(dir + "\\", dir + "/");
    const path = join(dir, "runner.ps1");
    await writeFile(path, runner);
    const result = spawnSync(process.env.QWEN_TEST_PWSH, ["-NoProfile", "-NonInteractive", "-File", path], { encoding: "utf8", timeout: 6000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(join(dir, `${prefix}-${runId}.rc`), "utf8"), "7", kind);
    assert.equal((await readFile(join(dir, `${prefix}-${runId}.out`), "utf8")).trimEnd(), "é", kind);
  }
});
