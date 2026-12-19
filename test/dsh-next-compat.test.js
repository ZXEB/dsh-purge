import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { detectSurface, isDesktopSurface, pathLooksDesktop } from "../lib/surface.js";
import * as desktop from "../lib/desktop.js";

function makeInstall(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-next-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = path.join(root, "DSH NEXT");
  const exe = path.join(install, "DSH NEXT.exe");
  const resources = path.join(install, "resources");
  // Electron（含 ELECTRON_RUN_AS_NODE）把 app.asar 呈现成目录，statSync().isFile() 为 false。
  fs.mkdirSync(path.join(resources, "app.asar"), { recursive: true });
  fs.writeFileSync(exe, "");
  return { root, install, exe, resources };
}

test("DSH NEXT.exe is recognised as a desktop surface", (t) => {
  const { exe, resources } = makeInstall(t);
  assert.equal(isDesktopSurface({ execPath: exe, resourcesPath: undefined, argv: [], env: {} }), true);
  assert.equal(detectSurface({ execPath: exe, resourcesPath: undefined, argv: [], env: {} }), "desktop");
  // resources/app.asar 在 Electron 里是目录而不是文件
  assert.equal(fs.statSync(path.join(resources, "app.asar")).isFile(), false);
  assert.equal(isDesktopSurface({ execPath: process.execPath, resourcesPath: resources, argv: [], env: {} }), true);
  // ELECTRON_RUN_AS_NODE 启动：argv 里带 resources/app.asar/lib/host.js
  const hostScript = path.join(resources, "app.asar", "lib", "host.js");
  assert.equal(pathLooksDesktop(hostScript), true);
  assert.equal(isDesktopSurface({ execPath: process.execPath, resourcesPath: undefined, argv: ["node", hostScript], env: {} }), true);
  // 普通 node 宿主仍是 web
  assert.equal(detectSurface({ execPath: process.execPath, resourcesPath: undefined, argv: [], env: {} }), "web");
});

test("desktop helpers recognise the DSH NEXT executable name", (t) => {
  const { install, exe } = makeInstall(t);
  for (const p of [
    "C:\\Program Files\\DSH NEXT\\DSH NEXT.exe",
    "C:\\Users\\x\\AppData\\Local\\Programs\\DSH NEXT\\dsh-next.exe",
    "C:\\x\\dsh next.exe",
    "C:\\x\\DSH-Next.exe",
  ]) {
    assert.equal(desktop.isDesktopExecutable(p), true, p);
    assert.equal(desktop.isOfficialHarnessExecutable(p), true, p);
  }
  assert.equal(desktop.looksLikeDesktopNameTail(install), true);
  assert.equal(desktop.looksLikeDesktopName(install), true);
  assert.equal(desktop.isDesktopExecutable("C:\\x\\DeepSeek Harness.exe"), true);

  const found = desktop.findDesktopAppExecutable({
    execPath: "C:\\Windows\\System32\\node.exe",
    resourcesPath: "",
    argv: [],
    env: { DSH_DESKTOP_INSTALL: install },
  });
  assert.equal(found, exe);
});

test("commonDesktopInstallDirs includes the DSH NEXT default location", () => {
  const dirs = desktop.commonDesktopInstallDirs(
    { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
    {},
  );
  const norm = (p) => path.normalize(p).toLowerCase();
  assert.ok(dirs.some((d) => norm(d) === norm("C:\\Users\\x\\AppData\\Local\\Programs\\DSH NEXT")));
  assert.ok(dirs.some((d) => norm(d) === norm("C:\\Program Files\\DSH NEXT")));
});

test("official restart script queries the current exe image name instead of a hard-coded one", () => {
  const script = desktop.officialRestartScript(
    "C:\\Program Files\\DSH NEXT\\DSH NEXT.exe",
    "C:\\Program Files\\DSH NEXT\\resources\\app.asar",
    "C:\\Users\\x\\.dsh",
  );
  assert.match(script, /var nm = "DSH NEXT\.exe";/);
  assert.match(script, /WHERE Name = '" \+ nm \+ "'/);
  assert.equal(script.includes("Name = 'DeepSeek Harness.exe'"), false);
  // 脚本里的 pids 片段本身不能是坏语法
  const line = script.split(/\r?\n/).find((l) => l.startsWith("function pids()"));
  assert.ok(line);
  assert.doesNotThrow(() => new Function(line));
});
