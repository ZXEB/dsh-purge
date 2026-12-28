import assert from "node:assert/strict";
import test from "node:test";
import {
  TOOL_FORMAT_RETRY_CODE,
  createHostRetryState,
  createNativeToolGuard,
  installNativeToolGuard,
  isToolLeak,
  retryFailureOf,
  sanitizeReplay,
} from "../lib/native-tool-compat.js";

const BASE = {
  provider: "opencode-go",
  model: "deepseek-v4.1-flash",
  tools: [{ name: "ops_bash" }],
  messages: [{ role: "user", content: [{ type: "text", text: "check status" }] }],
  sessionId: "session-test-1",
};

const DSML_LEAK =
  '全部确认完毕，准备执行。\n\n<｜DSML｜ invoke name="ops_bash">\n<parameter name="command">pwd</parameter>\n</｜DSML｜>';

function makeTextChunks(parts, finishKind = "stop") {
  const full = parts.join("");
  return [
    { type: "block-start", index: 0, blockType: "text" },
    ...parts.map((text) => ({ type: "text-delta", index: 0, text })),
    { type: "block-end", index: 0, block: { type: "text", text: full } },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
    { type: "finish", reason: { kind: finishKind } },
  ];
}

function makeNativeToolChunks() {
  return [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "reasoning-delta", index: 0, text: "thinking..." },
    { type: "block-end", index: 0, block: { type: "reasoning", text: "thinking..." } },
    { type: "block-start", index: 1, blockType: "tool-call" },
    { type: "tool-call-delta", index: 1, id: "call_1", name: "ops_bash", argumentsDelta: '{"command":"pwd"}' },
    { type: "block-end", index: 1, block: { type: "tool-call", id: "call_1", name: "ops_bash", arguments: '{"command":"pwd"}' } },
    { type: "usage", usage: { inputTokens: 12, outputTokens: 15, totalTokens: 27 } },
    { type: "finish", reason: { kind: "tool-calls" }, replayState: { ok: true } },
  ];
}

/**
 * Simulates the real DSH 0.4 agent loop: `llm/stream` + `agent/request-finish`.
 * request-finish fires for every attempt; only an error reason may be retried.
 */
function createSimulatedHost(attemptScripts) {
  const listeners = new Map();
  const requests = [];
  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event) || [];
        listeners.set(event, cur.filter((x) => x !== fn));
      };
    },
  };
  const dispose = installNativeToolGuard(ctx);

  const llm = {
    stream(request) {
      const chain = listeners.get("llm/stream") || [];
      const terminal = async function* () {
        requests.push(request);
        const script = attemptScripts.shift();
        if (!script) return;
        const src = typeof script === "function" ? script(request) : script;
        for await (const chunk of src) yield chunk;
      };
      return chain.reduceRight(
        (next, mw) => () => mw.call(llm, request, next),
        terminal,
      )();
    },
  };

  async function runStep(baseOptions) {
    const controller = new AbortController();
    const signal = baseOptions.signal || controller.signal;
    const attempts = [];
    for (let guard = 0; guard < 5; guard++) {
      const request = { ...baseOptions, signal };
      const chunks = [];
      for await (const chunk of llm.stream(request)) {
        chunks.push(chunk);
      }
      attempts.push(chunks);
      const finish = chunks.findLast((c) => c.type === "finish");
      if (finish?.reason?.kind === "error") {
        const errorListeners = listeners.get("agent/request-finish") || [];
        const payload = { reason: finish.reason, signal, turn: 1, step: 1, agent: { id: "agent-test" } };
        const action = await errorListeners.reduceRight(
          (next, fn) => () => Promise.resolve(fn(payload, next)),
          () => Promise.resolve(undefined),
        )();
        if (action?.kind === "retry") continue;
      }
      break;
    }
    return { attempts, requests, controller };
  }

  return { ctx, llm, runStep, dispose, listeners };
}

test("streams chunks incrementally in real time without whole-response buffering", async () => {
  let releaseSecond;
  const secondGate = new Promise((resolve) => {
    releaseSecond = resolve;
  });

  const { llm, dispose } = createSimulatedHost([
    async function* () {
      yield { type: "block-start", index: 0, blockType: "reasoning" };
      yield { type: "reasoning-delta", index: 0, text: "first token" };
      await secondGate;
      yield { type: "reasoning-delta", index: 0, text: " second token" };
      yield { type: "block-end", index: 0, block: { type: "reasoning", text: "first token second token" } };
      yield { type: "block-start", index: 1, blockType: "text" };
      yield { type: "text-delta", index: 1, text: "All good." };
      yield { type: "block-end", index: 1, block: { type: "text", text: "All good." } };
      yield { type: "usage", usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 } };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  ]);

  try {
    const iter = llm.stream({ ...BASE, signal: new AbortController().signal })[Symbol.asyncIterator]();
    const c1 = await iter.next();
    const c2 = await iter.next();
    // Both chunks MUST arrive BEFORE secondGate is released (proving zero whole-stream buffering).
    assert.equal(c1.done, false);
    assert.equal(c1.value.type, "block-start");
    assert.equal(c2.done, false);
    assert.deepEqual(c2.value, { type: "reasoning-delta", index: 0, text: "first token" });

    releaseSecond();
    const rest = [];
    for (let step = await iter.next(); !step.done; step = await iter.next()) {
      rest.push(step.value);
    }
    assert.equal(rest.at(-1).type, "finish");
    assert.equal(rest.at(-1).reason.kind, "stop");
  } finally {
    dispose();
  }
});

test("inline backtick split across text-delta chunks flushes cleanly without losing text", async () => {
  const host = createSimulatedHost([
    makeTextChunks(["Example: `<DSML|invoke", ' name="ops_bash">` end.']),
  ]);
  try {
    const { attempts, requests } = await host.runStep(BASE);
    assert.equal(requests.length, 1);
    assert.equal(attempts.length, 1);
    const joined = attempts[0]
      .filter((c) => c.type === "text-delta")
      .map((c) => c.text)
      .join("");
    assert.equal(joined, 'Example: `<DSML|invoke name="ops_bash">` end.');
    assert.equal(attempts[0].at(-1).reason.kind, "stop");
  } finally {
    host.dispose();
  }
});

test("DSML leak triggers one host retry with FORMAT_NOTICE and streams native tool-call", async () => {
  const host = createSimulatedHost([
    makeTextChunks(["全部确认完毕，准备执行。\n\n", '<｜DSML｜ invoke name="ops_bash">\n<parameter name="command">pwd</parameter>\n</｜DSML｜>']),
    makeNativeToolChunks(),
  ]);
  try {
    const { attempts, requests } = await host.runStep(BASE);
    assert.equal(requests.length, 2);
    assert.equal(attempts.length, 2);
    // Attempt 1 suppressed the leaked DSML delta and ended with retryable code.
    assert.equal(
      attempts[0].some((c) => c.type === "text-delta" && isToolLeak(c.text)),
      false,
    );
    assert.equal(attempts[0].at(-1).reason.kind, "error");
    assert.equal(attempts[0].at(-1).reason.failure.code, TOOL_FORMAT_RETRY_CODE);
    assert.equal(attempts[0].at(-1).reason.failure.retryable, true);
    // Attempt 2 received FORMAT_NOTICE and succeeded with native tool-call.
    assert.match(requests[1].system, /native tool_calls/);
    assert.equal(attempts[1].at(-1).reason.kind, "tool-calls");
    assert.deepEqual(attempts[1].at(-1).replayState, { ok: true });
  } finally {
    host.dispose();
  }
});

test("double DSML leak stops cleanly with terminal DSH_TOOL_FORMAT", async () => {
  const host = createSimulatedHost([
    makeTextChunks([DSML_LEAK]),
    makeTextChunks([DSML_LEAK]),
    makeNativeToolChunks(),
  ]);
  try {
    const { attempts, requests } = await host.runStep(BASE);
    assert.equal(requests.length, 2, "must not retry more than once");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].at(-1).reason.kind, "error");
    assert.equal(attempts[1].at(-1).reason.failure.code, "DSH_TOOL_FORMAT");
    assert.equal(attempts[1].at(-1).reason.failure.retryable, false);
  } finally {
    host.dispose();
  }
});

test("installNativeToolGuard is idempotent and disposes stream plus new and legacy result hooks", () => {
  const registered = [];
  let disposed = 0;
  let active = 0;
  const ctx = {
    on(event) {
      registered.push(event);
      active += 1;
      return () => {
        disposed += 1;
        active -= 1;
      };
    },
  };
  const d1 = installNativeToolGuard(ctx);
  const d2 = installNativeToolGuard(ctx);
  assert.deepEqual(registered, ["agent/request-finish", "agent/request-error", "llm/stream"]);
  d2();
  assert.equal(disposed, 0);
  d1();
  assert.equal(disposed, 3);
  assert.equal(active, 0);
  assert.equal(ctx.__dshPurgeNativeToolGuard, undefined);
});

test("request-finish retries only the guard's own error reason, never a successful attempt", async () => {
  const listeners = new Map();
  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
  };
  const dispose = installNativeToolGuard(ctx);
  try {
    const handler = listeners.get("agent/request-finish")[0];
    const live = new AbortController().signal;
    assert.equal(await handler({ reason: { kind: "stop" }, signal: live }, () => undefined), undefined);
    assert.equal(await handler({ reason: { kind: "tool-calls" }, signal: live }, () => undefined), undefined);
    assert.equal(await handler({ reason: { kind: "error", failure: { code: "RATE_LIMIT" } }, signal: live }, () => 42), 42);
    assert.deepEqual(await handler({ reason: { kind: "error", failure: { code: TOOL_FORMAT_RETRY_CODE } }, signal: live }, () => undefined), { kind: "retry" });
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(await handler({ reason: { kind: "error", failure: { code: TOOL_FORMAT_RETRY_CODE } }, signal: aborted.signal }, () => 7), 7);
    // Old payload shape remains supported by the legacy request-error listener.
    const old = listeners.get("agent/request-error")[0];
    assert.deepEqual(await old({ failure: { code: TOOL_FORMAT_RETRY_CODE }, signal: live }, () => undefined), { kind: "retry" });
    assert.equal(retryFailureOf({ reason: { kind: "aborted", failure: { code: "X" } }, signal: live }), null);
    assert.equal(retryFailureOf(null), null);
  } finally {
    dispose();
  }
});

test("createHostRetryState isolates by signal and validates message length", () => {
  const state = createHostRetryState();
  const s1 = new AbortController().signal;
  const s2 = new AbortController().signal;
  state.mark({ signal: s1, messages: [1, 2] });
  assert.equal(state.consume({ signal: s2, messages: [1, 2] }), false);
  assert.equal(state.consume({ signal: s1, messages: [1, 2, 3] }), false);

  state.mark({ signal: s1, messages: [1, 2] });
  assert.equal(state.consume({ signal: s1, messages: [1, 2] }), true);
  assert.equal(state.consume({ signal: s1, messages: [1, 2] }), false);
});

test("standalone createNativeToolGuard fallback still works without hostRetry", async () => {
  const guard = createNativeToolGuard();
  const outputs = [makeTextChunks([DSML_LEAK]), makeNativeToolChunks()];
  const requests = [];
  const host = {
    stream(request) {
      return guard.call(host, request, async function* () {
        requests.push(request);
        for (const chunk of outputs.shift() || []) yield chunk;
      });
    },
  };
  const chunks = [];
  for await (const chunk of host.stream(BASE)) chunks.push(chunk);
  assert.equal(requests.length, 2);
  assert.equal(chunks.at(-1).reason.kind, "tool-calls");
});

test("latest DeepSeek models are guarded on opencode-go, custom relays and vendor-prefixed ids", async () => {
  for (const route of [
    { provider: "opencode-go", model: "deepseek-v4-pro" },
    { provider: "opencode-go", model: "deepseek-v4.1-flash-1017" },
    { provider: "ocgoawa", model: "deepseek-v4.1-flash" },
    { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash" },
    { provider: "deepseek", model: "deepseek-flash" },
  ]) {
    const host = createSimulatedHost([makeTextChunks([DSML_LEAK]), makeNativeToolChunks()]);
    try {
      const { attempts, requests } = await host.runStep({ ...BASE, ...route });
      assert.equal(requests.length, 2, `${route.provider}/${route.model} retries once`);
      assert.equal(attempts[1].at(-1).reason.kind, "tool-calls");
    } finally {
      host.dispose();
    }
  }
});

test("official deepseek-official route and non-DeepSeek models are left untouched", async () => {
  for (const route of [
    { provider: "deepseek-official", model: "deepseek-flash" },
    { provider: "deepseek-official", model: "deepseek-v4-pro" },
    { provider: "opencode-go", model: "gpt-6-luna" },
    { provider: "proapi", model: "gpt-6.1-sol" },
  ]) {
    const host = createSimulatedHost([makeTextChunks([DSML_LEAK]), makeNativeToolChunks()]);
    try {
      const { attempts, requests } = await host.runStep({ ...BASE, ...route });
      assert.equal(requests.length, 1, `${route.provider}/${route.model} passes through`);
      assert.equal(attempts[0].at(-1).reason.kind, "stop");
    } finally {
      host.dispose();
    }
  }
});

test("DeepSeek route without offered tools is left untouched", async () => {
  const host = createSimulatedHost([makeTextChunks([DSML_LEAK]), makeNativeToolChunks()]);
  try {
    const { attempts, requests } = await host.runStep({ ...BASE, provider: "opencode-go", model: "deepseek-v4-pro", tools: [] });
    assert.equal(requests.length, 1);
    assert.equal(attempts[0].at(-1).reason.kind, "stop");
  } finally {
    host.dispose();
  }
});

test("sanitizeReplay drops leaked text and old-turn reasoning without mutating input", () => {
  const leaked = Object.freeze({
    role: "assistant",
    source: Object.freeze({ replayState: { raw: 1 } }),
    content: Object.freeze([
      Object.freeze({ type: "reasoning", text: "old thoughts" }),
      Object.freeze({ type: "text", text: DSML_LEAK }),
    ]),
  });
  const user = Object.freeze({ role: "user", content: Object.freeze([{ type: "text", text: "go" }]) });
  const cleaned = sanitizeReplay(Object.freeze([leaked, user]));
  assert.equal(cleaned.changed, true);
  assert.equal(cleaned.messages[0].source.replayState, undefined);
  assert.equal(cleaned.messages[0].content.some((b) => b.type === "reasoning"), false);
  assert.match(cleaned.messages[0].content[0].text, /not executed/);
});
