import assert from "node:assert/strict";
import test from "node:test";
import { inboxBusy, installContinueRetry } from "../lib/continue-retry.js";

function makeCtx() {
  const listeners = new Map();
  const ctx = {
    on(event, handler) {
      const row = { handler, disposed: false };
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(row);
      return () => { row.disposed = true; };
    },
  };
  return { ctx, listeners };
}

const liveSignal = () => new AbortController().signal;
const failureReason = (code = "TRANSIENT") => ({ kind: "error", failure: { code, retryable: true } });

test("autoRetry uses agent/request-finish, never retries a successful or aborted attempt", async (t) => {
  const { ctx, listeners } = makeCtx();
  const runtime = installContinueRetry(ctx, { config: { autoRetry: true, retryMax: 1, autoContinue: false } });
  t.after(() => {
    runtime.dispose();
    delete globalThis.__dshPurgeRetryPending;
  });
  const handler = listeners.get("agent/request-finish")[0].handler;
  const signal = liveSignal();
  const base = { agent: { id: "session-new-api" }, turn: 1, step: 1, signal };
  const downstream = () => "downstream";

  // A successful attempt must never be retried, even though its finish event fired.
  assert.equal(await handler({ ...base, reason: { kind: "stop" } }, downstream), "downstream");
  assert.equal(globalThis.__dshPurgeRetryPending, undefined);
  assert.equal(await handler({ ...base, reason: { kind: "tool-calls" } }, downstream), "downstream");
  assert.equal(globalThis.__dshPurgeRetryPending, undefined);

  // A permanent failure is delegated downstream without setting the retry flag.
  assert.equal(await handler({ ...base, reason: failureReason("AUTH") }, downstream), "downstream");
  assert.equal(globalThis.__dshPurgeRetryPending, undefined);

  // One transient failure is retried once; the duplicate event for the same step cannot loop.
  assert.deepEqual(await handler({ ...base, reason: failureReason() }, downstream), { kind: "retry" });
  assert.equal(globalThis.__dshPurgeRetryPending, true);
  delete globalThis.__dshPurgeRetryPending;
  assert.equal(await handler({ ...base, reason: failureReason() }, downstream), "downstream");
  assert.equal(globalThis.__dshPurgeRetryPending, undefined);

  // An already-aborted signal is not retried.
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await handler({ ...base, agent: { id: "other-session" }, signal: aborted.signal, reason: failureReason() }, downstream), "downstream");
  assert.equal(globalThis.__dshPurgeRetryPending, undefined);
});

test("downstream retry and legacy request-error behavior are preserved", async (t) => {
  const { ctx, listeners } = makeCtx();
  const runtime = installContinueRetry(ctx, { config: { autoRetry: true, retryMax: 2, autoContinue: false } });
  t.after(() => {
    runtime.dispose();
    delete globalThis.__dshPurgeRetryPending;
  });
  const finish = listeners.get("agent/request-finish")[0].handler;
  const legacy = listeners.get("agent/request-error")[0].handler;
  const common = { agent: { id: "session-downstream" }, turn: 2, step: 3, signal: liveSignal() };
  assert.deepEqual(await finish({ ...common, reason: failureReason() }, async () => ({ kind: "retry" })), { kind: "retry" });
  assert.equal(globalThis.__dshPurgeRetryPending, undefined);
  assert.deepEqual(await legacy({ ...common, failure: { code: "TRANSIENT" } }, () => undefined), { kind: "retry" });
  assert.equal(globalThis.__dshPurgeRetryPending, true);
  delete globalThis.__dshPurgeRetryPending;
  assert.equal(await legacy({ ...common, failure: { code: "TRANSIENT" } }, () => undefined), undefined);
});

test("autoContinue recognizes 0.4 boolean hasPending inbox and resumes an abnormal idle turn once", async (t) => {
  const { ctx, listeners } = makeCtx();
  assert.equal(inboxBusy({ inbox: { hasPending: true } }), true);
  assert.equal(inboxBusy({ inbox: { hasPending: false } }), false);
  // Older shape stays recognized.
  assert.equal(inboxBusy({ inbox: { hasPending: () => true } }), true);

  const runtime = installContinueRetry(ctx, {
    config: { autoRetry: false, autoContinue: true, continueMax: 1, retryMax: 1, continueText: "继续" },
  });
  t.after(() => runtime.dispose());
  const status = listeners.get("agent/status")[0].handler;
  const calls = [];
  const events = [
    { type: "step/start", seq: 1 },
    { type: "turn/end", seq: 2, data: { reason: { kind: "error", failure: { code: "TRANSIENT" } } } },
  ];
  const agent = {
    id: "session-auto-continue",
    status: "idle",
    inbox: { hasPending: false },
    followup(message) { calls.push(message); },
    session: { snapshotEvents: () => events },
  };
  status({ agent, status: "idle" });
  await new Promise((resolve) => setTimeout(resolve, 370));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].role, "user");
  assert.equal(calls[0].content[0].text, "继续");
  assert.equal(calls[0].source.kind, "dsh-purge");
  // A pending inbox suppresses another auto-continue.
  agent.inbox.hasPending = true;
  const busy = { ...agent, id: "session-busy" };
  status({ agent: busy, status: "idle" });
  await new Promise((resolve) => setTimeout(resolve, 370));
  assert.equal(calls.length, 1);
});
