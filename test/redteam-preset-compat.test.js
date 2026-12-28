import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { installPreset, repairDelegation } from "../lib/redteam/index.js";
import { readPresetDefinition } from "../lib/redteam/preset-composition.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const templatePath = path.join(root, "presets", "redteam", "agent.cordis.yml");
const RETIRED = ["workflow-ptc", "tool-workflow", "tool-ralph"];

function assertCurrentPreset(text) {
  for (const id of RETIRED) {
    assert.equal(new RegExp(`^\\s*- id: ${id}\\s*$`, "m").test(text), false, `retired row: ${id}`);
  }
  assert.equal(text.includes("@deepseek-ai/dsh-workflow-ptc"), false);
  assert.equal(text.includes("@deepseek-ai/dsh-tool-workflow"), false);
  assert.equal(text.includes("@deepseek-ai/dsh-tool-ralph"), false);
  for (const row of ["tool-subagent-control", "tool-subagent", "tool-subagent-fork", "tool-ask-user", "tool-todo"]) {
    assert.match(text, new RegExp(`^\\s*- id: ${row}\\s*$`, "m"));
  }
}

test("redteam template ships only tool rows present in DSH 0.4.0-rc.1", () => {
  assertCurrentPreset(fs.readFileSync(templatePath, "utf8"));
});

test("legacy redteam rows are removed without losing delegations or user content", () => {
  // installPreset normalizes CRLF before handing the text to the migration.
  const template = fs.readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const remaining = "\n# ── remaining model-facing rows";
  const legacyRows = [
    "    - id: workflow-ptc",
    "      name: '@deepseek-ai/dsh-workflow-ptc'",
    "      config:",
    "        provider: spawn",
    "",
    "    - id: tool-workflow",
    "      name: '@deepseek-ai/dsh-tool-workflow'",
    "",
    "    - id: tool-ralph",
    "      name: '@deepseek-ai/dsh-tool-ralph'",
    "      config:",
    "        subagentProvider: spawn",
    "",
  ].join("\n");
  assert.ok(template.includes(remaining));
  const injected = template.replace(
    remaining,
    "\n" + legacyRows + remaining,
  ).replace(
    "        modelDiscovery: true",
    "        modelDiscovery: true\n        # user-customized-comment-keep",
  );
  const repaired = repairDelegation(injected);
  assert.equal(repaired.changed, true);
  assertCurrentPreset(repaired.text);
  assert.match(repaired.text, /# user-customized-comment-keep/);
  assert.match(repaired.text, /maxDepth: 1/);
  assert.equal(repaired.text.includes("workflowEngine: true"), false);
  // Second pass is a no-op, including on the clean package template.
  assert.equal(repairDelegation(repaired.text).changed, false);
  assert.equal(repairDelegation(template).changed, false);
});

test("installPreset upgrades an existing rc.1-broken user preset in place and registers cleanly", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-preset-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const target = path.join(home, ".agent-presets", "redteam");
  fs.mkdirSync(target, { recursive: true });
  const remaining = "\n# ── remaining model-facing rows";
  const original = fs.readFileSync(templatePath, "utf8").replace(
    remaining,
    "\n    - id: workflow-ptc\n      name: '@deepseek-ai/dsh-workflow-ptc'\n      config:\n        provider: spawn\n\n    - id: tool-workflow\n      name: '@deepseek-ai/dsh-tool-workflow'\n\n    - id: tool-ralph\n      name: '@deepseek-ai/dsh-tool-ralph'\n      config:\n        subagentProvider: spawn\n        maxRounds: 64\n" + remaining,
  );
  assert.match(original, /^    - id: workflow-ptc$/m);
  fs.writeFileSync(path.join(target, "agent.cordis.yml"), original);
  fs.writeFileSync(path.join(target, "preset.yml"), fs.readFileSync(path.join(root, "presets", "redteam", "preset.yml")));
  const result = installPreset({ force: false });
  assert.equal(result.action, "repaired");
  assert.match(result.repaired, /delegation/);
  const written = fs.readFileSync(path.join(target, "agent.cordis.yml"), "utf8");
  assertCurrentPreset(written);
  const def = readPresetDefinition("redteam", target);
  assert.ok(def.plugins.length > 0);
  assert.equal(JSON.stringify(def).includes("workflow-ptc"), false);
  // Existing user edits remain; a second install is stable.
  assert.equal(installPreset({ force: false }).action, "kept");
});
