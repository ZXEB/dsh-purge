import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as desktop from "../lib/desktop.js";
import * as core from "../lib/core.js";

test("asar swap script logs attempts, re-kills before every retry and records its result (#17)", () => {
  const ps = desktop.asarSwapScriptText();
  assert.match(ps, /\[string\]\$ResultPath/);
  assert.match(ps, /\[string\]\$LogPath/);
  assert.match(ps, /function Write-SwapLog/);
  assert.match(ps, /function Save-SwapResult/);
  // 每次改名重试之前都先清一次本安装目录的进程（官方崩溃恢复/手拉会重启并重新握住 app.asar）
  const loop = ps.slice(ps.indexOf("for ($i = 1; $i -le 60; $i++)"));
  assert.ok(loop.length > 0, "retry loop present");
  assert.ok(loop.indexOf("Stop-HarnessInstall") >= 0, "kill inside retry loop");
  assert.ok(loop.indexOf("Stop-HarnessInstall") < loop.indexOf("Move-Item"), "kill before Move-Item");
  assert.match(loop, /Move-Item[^\n]*-ErrorAction Stop/);
  assert.match(ps, /Save-SwapResult \$true/);
  assert.match(ps, /Save-SwapResult \$false/);
  // 不再只在第 20 / 50 次补杀
  assert.equal(ps.includes("$i -eq 20 -or $i -eq 50"), false);
  assert.match(ps, /function Invoke-HarnessRelaunch/);
  assert.match(ps, /Clear-HarnessInheritedEnv/);
  assert.match(ps, /RedirectStandardOutput \$outFile -RedirectStandardError \$errFile/);
  assert.match(ps, /-WorkingDirectory \$launchDir/);
  assert.match(ps, /if \(\$healthy\)/);
  assert.match(ps, /Save-SwapResult \$true \$tries '' 'renamed' \$true \$script:relaunchedPid \$script:relaunchAttempts/);
  assert.match(ps, /Save-SwapResult \$true \$tries '' 'renamed-relaunch-failed' \$false 0 \$script:relaunchAttempts/);
  assert.doesNotMatch(ps, /Start-Process -FilePath \$ExePath -PassThru; Write-SwapLog/);
});

test("idle rename script also logs and records its result (#17)", () => {
  const ps = desktop.asarIdleRenameScriptText();
  assert.match(ps, /\[string\]\$ResultPath/);
  assert.match(ps, /function Write-SwapLog/);
  assert.match(ps, /Save-SwapResult \$true/);
  assert.match(ps, /Save-SwapResult \$false/);
  assert.match(ps, /function Invoke-HarnessRelaunch/);
  assert.match(ps, /if \(Invoke-HarnessRelaunch\)/);
  assert.match(ps, /relaunched = \$relaunched; relaunchPid = \$relaunchPid; relaunchAttempts = \$relaunchAttempts/);
});

test("swap result/log live under $DSH_HOME/dsh-purge and read back through gather helpers (#17)", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  });
  assert.equal(desktop.asarSwapResultPath(), path.join(home, "dsh-purge", "asar-swap-result.json"));
  assert.equal(desktop.asarSwapLogPath(), path.join(home, "dsh-purge", "asar-swap.log"));
  assert.equal(core.readAsarSwapResult(home), null);

  fs.mkdirSync(path.join(home, "dsh-purge"), { recursive: true });
  fs.writeFileSync(
    desktop.asarSwapResultPath(),
    JSON.stringify({ ok: false, attempts: 60, lastError: "EBUSY: resource busy or locked" }),
    "utf8",
  );
  const result = core.readAsarSwapResult(home);
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 60);

  desktop.appendSwapLog("unit test line");
  assert.match(fs.readFileSync(desktop.asarSwapLogPath(), "utf8"), /unit test line/);
});

test("Windows launcher resolves the in-box PowerShell executable without inherited PATH", { skip: process.platform !== "win32" }, () => {
  const ps = desktop.windowsPowerShellExe({ SystemRoot: "C:\\Windows", PATH: "" });
  assert.equal(ps, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(fs.existsSync(ps), true);
  assert.doesNotMatch(desktop.restartOfficialHarness.toString(), /relying on PowerShell to kill Electron first/);
  const launch = desktop.windowsPowerShellLaunch(["-File", "D:\\path with spaces\\swap.ps1"], { SystemRoot: "C:\\Windows" });
  assert.equal(launch.engine, "detached-cmd-powershell");
  assert.equal(launch.file, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(launch.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.match(launch.args[3], /^""C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" "-File" "D:\\path with spaces\\swap\.ps1""$/);
  assert.equal(launch.options.detached, true);
  assert.equal(launch.options.windowsVerbatimArguments, true);
});

test("detached swap owns shutdown: the host must not speculatively process.exit without a restart runtime", () => {
  const source = fs.readFileSync(new URL("../lib/desktop.js", import.meta.url), "utf8");
  const start = source.indexOf("export function scheduleAsarSwapRestart(");
  const end = source.indexOf("export function windowsPowerShellExe", start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.match(body, /const launched = windowsPowerShellLaunch\(/);
  assert.match(body, /child\.on\("spawn"/);
  assert.match(body, /child\.on\("exit"/);
  assert.match(body, /child\.on\("error"/);
  const noRuntime = body.slice(body.indexOf("if (!runtime) {"), body.indexOf("logInternal(\"asar swap: handing off restart"));
  assert.doesNotMatch(noRuntime, /process\.exit/);
});
