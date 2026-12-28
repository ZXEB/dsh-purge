import assert from "node:assert/strict";
import test from "node:test";
import { hostPromptKeepsInject } from "../lib/host-clean.js";
import * as core from "../lib/core.js";

const rc1Snippet = [
  "  includeHarnessIdentity: z.boolean().default(true).volatile(),",
  "  this.section({",
  '    name: "harness:identity",',
  '\t\t\ttext: () => config.includeHarnessIdentity.get() ? "You are an AI agent powered by DeepSeek Harness." : ""',
  "  });",
].join("\n");
const rc1Identity = core.ALL_PATCHES.find((p) => p.id === 25);

test("DSH 0.4 getter-form identity section gets stripped and is recognized as host-clean", () => {
  const original = "// system-prompt/assemble\n" + rc1Snippet;
  assert.equal(hostPromptKeepsInject(original), false);
  const after = core.applyReplacementsToText(original, rc1Identity, "system-prompt");
  assert.equal(after.changed, true);
  assert.match(after.text, /includeHarnessIdentity: z\.boolean\(\)\.default\(false\)\.volatile\(\)/);
  assert.match(after.text, /text: \(\) => "", \/\/ \[dsh-purge\] identity stripped/);
  assert.equal(after.text.includes("You are an AI agent powered by DeepSeek Harness."), false);
  assert.equal(hostPromptKeepsInject(after.text), true);
  // Re-applying on an already patched module is idempotent.
  assert.equal(core.applyReplacementsToText(after.text, rc1Identity, "system-prompt").changed, false);
});

test("legacy literal identity replacement stays effective", () => {
  const old = 'text: "You are an AI agent powered by DeepSeek Harness."';
  const after = core.applyReplacementsToText(old, rc1Identity, "system-prompt");
  assert.equal(after.changed, true);
  assert.match(after.text, /identity stripped/);
});
