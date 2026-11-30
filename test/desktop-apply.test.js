import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyPatchesAllHosts } from "../lib/core.js";

function writeFile(fp, content) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content);
}

function writeAsar(fp, files) {
  const header = { files: {} };
  const contents = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const parts = name.split("/");
    const basename = parts.pop();
    let dir = header.files;
    for (const part of parts) dir = (dir[part] ||= { files: {} }).files;
    const bytes = Buffer.from(content);
    dir[basename] = { size: bytes.length, offset: String(offset) };
    contents.push(bytes);
    offset += bytes.length;
  }
  const json = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + json.length, 4);
  prefix.writeUInt32LE(json.length, 12);
  writeFile(fp, Buffer.concat([prefix, json, ...contents]));
}

test("sealed desktop Apply keeps unverified files out of resources/app", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-apply-"));
  const install = path.join(root, "DeepSeek Harness");
  const resources = path.join(install, "resources");
  const exe = path.join(install, "DeepSeek Harness.exe");
  const archive = path.join(resources, "app.asar");
  const appDir = path.join(resources, "app");
  const dshHome = path.join(root, "home");
  const webBase = path.join(root, "web", "node_modules", "@deepseek-ai");
  const original = '// [dsh-purge] identity stripped\nconst value = "original";';
  const patched = '// [dsh-purge] identity stripped\n// [dsh-purge] complete prompt keeps inject\nconst value = "patched";';
  const incompatible = 'const value = "incompatible";';
  const prompt = "dsh-system-prompt/lib/index.js";
  const instructions = "dsh-agent-instructions/lib/index.js";
  const desktopBase = "node_modules/@deepseek-ai";
  const desktopPrompt = path.join(appDir, desktopBase, prompt);
  const webPrompt = path.join(webBase, prompt);
  const stamp = path.join(dshHome, "dsh-purge", "unpacked-asar.json");
  const env = { DSH_SURFACE: "desktop", DSH_DESKTOP_INSTALL: install, DSH_HOME: dshHome, DSH_BASE: webBase };
  const priorEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  // Direct resource lookup takes precedence over any real desktop installation on the test machine.
  const priorResources = process.resourcesPath;
  const priorExecPath = process.execPath;
  process.resourcesPath = resources;
  process.execPath = exe;
  t.after(() => {
    for (const [name, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (priorResources === undefined) delete process.resourcesPath;
    else process.resourcesPath = priorResources;
    process.execPath = priorExecPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  writeFile(exe, "");
  writeFile(path.join(webBase, instructions), "");
  writeFile(webPrompt, original);
  writeFile(`${webPrompt}.dshpurge.bak`, "earlier backup");
  const pack = (content) => writeAsar(archive, {
    [`${desktopBase}/${instructions}`]: "",
    [`${desktopBase}/${prompt}`]: content,
    "main.js": 'const shell = "original";',
  });
  const patches = [{
    id: 1001, name: "fixture prompt", file: "system-prompt", strictFiles: true,
    markers: ["complete prompt keeps inject"],
    replacements: [{ pattern: original, replace: patched }],
  }, {
    id: 1002, name: "fixture shell", file: "desktop-shell",
    replacements: [{ pattern: '"original"', replace: '"patched"' }],
  }];
  let installed = false;
  const apply = (selectedPatches = patches) => applyPatchesAllHosts(selectedPatches, {
    forApply: true,
    hooksDeny: {
      settings: {},
      selectPatches(selected) {
        assert.equal(fs.existsSync(appDir), installed);
        return selected;
      },
    },
  });

  pack(incompatible);
  const failed = await apply();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /#1001/);
  assert.equal(fs.existsSync(appDir), false);
  assert.deepEqual(fs.readdirSync(resources), ["app.asar"]);
  assert.equal(fs.existsSync(stamp), false);
  assert.equal(fs.readFileSync(webPrompt, "utf8"), original);
  assert.equal(fs.readFileSync(`${webPrompt}.dshpurge.bak`, "utf8"), "earlier backup");

  pack(original);
  const success = await apply();
  assert.equal(success.ok, true, success.error);
  installed = true;
  assert.equal(success.desktopAiBase, path.join(appDir, desktopBase));
  assert.equal(fs.readFileSync(desktopPrompt, "utf8"), patched);
  assert.equal(fs.readFileSync(path.join(appDir, "main.js"), "utf8"), 'const shell = "patched";');
  assert.equal(fs.readFileSync(webPrompt, "utf8"), patched);
  const previousStamp = fs.readFileSync(stamp, "utf8");
  const desktopReport = success.hosts.find((host) => host.aiBase === success.desktopAiBase).report;
  assert.equal(desktopReport.find((row) => row.patch_id === 1002).path, path.join(appDir, "main.js"));

  const failedReuse = await apply([{
    ...patches[1], replacements: [{ pattern: '"patched"', replace: '"transient"' }],
  }, {
    id: 1003, name: "missing anchor", file: "agent-instructions", strictFiles: true,
    replacements: [{ pattern: "never found", replace: "unused" }],
  }]);
  assert.equal(failedReuse.ok, false);
  assert.match(failedReuse.error, /#1003/);
  assert.equal(fs.readFileSync(path.join(appDir, "main.js"), "utf8"), 'const shell = "patched";');
  assert.equal(fs.readFileSync(stamp, "utf8"), previousStamp);

  pack(incompatible);
  const badUpgrade = await apply();
  assert.equal(badUpgrade.ok, false);
  assert.equal(fs.readFileSync(desktopPrompt, "utf8"), patched);
  assert.equal(fs.readFileSync(stamp, "utf8"), previousStamp);
  assert.deepEqual(fs.readdirSync(resources).sort(), ["app", "app.asar"]);
});
