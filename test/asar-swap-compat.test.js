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
});

test("idle rename script also logs and records its result (#17)", () => {
  const ps = desktop.asarIdleRenameScriptText();
  assert.match(ps, /\[string\]\$ResultPath/);
  assert.match(ps, /function Write-SwapLog/);
  assert.match(ps, /Save-SwapResult \$true/);
  assert.match(ps, /Save-SwapResult \$false/);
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
