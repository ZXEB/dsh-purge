// Native tool-call channel guard.
//
// Some routes (observed first on `opencode-go` serving `deepseek-v4.1-flash`)
// end a response with the tool invocation serialized as *assistant text* —
// DeepSeek DSML blocks such as `<DSML|invoke name="ops_bash">` — instead of
// emitting native `tool-call` blocks. Nothing executes, and the turn stalls.
// The same family now ships as `deepseek-flash` (DeepSeek-V4.1-Flash),
// `deepseek-v4-pro` (DeepSeek-V4-Pro) and through custom OpenAI-compatible
// relays (opencode-go clones, openrouter-style `vendor/model` ids); all of
// them are covered below, while the official `deepseek-official` Messages
// route stays untouched.
//
// This guard never parses text into calls: rewriting assistant prose into
// executable calls would be an injection surface. Instead it
//   1. drops stale replay state (old reasoning / failed DSML text), so the
//      malformed turn does not poison later requests, and
//   2. streams responses live (preserving true TTFT and decode TPS) and, when
//      a response ends with leaked DSML text, asks the host retry loop to retry
//      once with an explicit "use the native channel" notice.
// A second leak surfaces `DSH_TOOL_FORMAT` so the loop stops instead of retrying
// forever.

const MAX_BUFFER_CHARS = 8 * 1024 * 1024;
const HOST_RETRY_TTL_MS = 120_000;
const HOST_RETRY_FALLBACK_CAP = 128;

export const TOOL_FORMAT_RETRY_CODE = "DSH_TOOL_FORMAT_RETRY";

const FORMAT_NOTICE =
  "Tool protocol: use the API native tool_calls channel with the supplied tool schemas. " +
  "Never write DSML/XML tool invocations or executable tool drafts in assistant text. " +
  "A previous malformed tool request did not execute; issue the intended call through the native tool channel.";

const QUICK_LEAK_HINT = /DSML|function_calls|tool_calls|<\/parameter>/i;

/** Strip fenced code, inline code and blockquotes: examples in prose are not leaks. */
function withoutCodeFences(text) {
  return text
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, "\n")
    .replace(/(`+)[\s\S]*?\1/g, "")
    .replace(/(^|\n)[ \t]*>[^\n]*/g, "\n");
}

/** A DSML / XML tool envelope written as assistant prose. */
export function isToolLeak(text) {
  const visible = withoutCodeFences(String(text || ""));
  return (
    /<\/?[|｜]*DSML[|｜]*\s*(?:invoke|parameter|calls|function_calls|tool_calls)\b/i.test(visible) ||
    /<\/?(?:function_calls|tool_calls)\s*>/i.test(visible) ||
    (/<\/parameter>\s*$/i.test(visible) && /\btools\.[A-Za-z_]\w*\s*\(/.test(visible))
  );
}

/**
 * Remove replay state that keeps a failed turn alive: leaked DSML text, and
 * reasoning from turns older than the latest user message.
 *
 * @param messages - provider-shaped message list.
 * @returns the cleaned list and whether anything changed.
 */
export function sanitizeReplay(messages = []) {
  let lastUser = -1;
  for (let i = 0; i < messages.length; i++) if (messages[i].role === "user") lastUser = i;
  let changed = false;
  const cleaned = messages.map((message, i) => {
    if (message.role !== "assistant") return message;
    const hasCalls = message.content?.some((block) => block.type === "tool-call");
    const leak = !hasCalls && message.content?.some((block) => block.type === "text" && isToolLeak(block.text));
    const oldReasoning = i < lastUser && message.content?.some((block) => block.type === "reasoning");
    if (!leak && !oldReasoning) return message;
    changed = true;
    const content = message.content
      .filter((block) => block.type !== "reasoning")
      .map((block) =>
        leak && block.type === "text" && isToolLeak(block.text)
          ? { type: "text", text: "[Previous malformed tool request was not executed.]" }
          : block,
      );
    // The provider replay state still carries the original reasoning/text.
    const { replayState, ...source } = message.source || {};
    return {
      ...message,
      source,
      content: content.length ? content : [{ type: "text", text: "[Earlier reasoning omitted.]" }],
    };
  });
  return { messages: changed ? cleaned : messages, changed };
}

/**
 * DeepSeek V4-family chat models can leak DSML tool syntax as plain text on an
 * OpenAI-compatible wire. Matches `deepseek-flash`, `deepseek-v4-pro`,
 * `deepseek-v4.1-flash`, dated/experimental suffixes and `vendor/model` ids.
 */
const DSML_LEAK_MODEL =
  /^(?:[A-Za-z0-9._-]+\/)?deepseek-(?:flash|v\d+(?:\.\d+){0,2}(?:-(?:flash|pro))?)(?:$|[-:_])/i;

/** Guards every non-official DeepSeek route that offers tools to the model. */
function eligible(options) {
  if (!options || options.purpose) return false;
  // The official Messages adapter has a native tool channel and never leaks DSML.
  if (options.provider === "deepseek-official") return false;
  if (!DSML_LEAK_MODEL.test(options.model || "")) return false;
  return options.tools?.some((tool) => !tool.deferLoading) === true;
}

function isToolCallChunk(chunk) {
  return (
    chunk?.type === "tool-call-delta" ||
    (chunk?.type === "block-start" && chunk.blockType === "tool-call") ||
    (chunk?.type === "block-end" && chunk.block?.type === "tool-call")
  );
}

function finalErrorChunk(code, message, retryable) {
  return {
    type: "finish",
    reason: {
      kind: "error",
      failure: { code, message, retryable },
    },
  };
}

function makeTerminalLeakError() {
  return finalErrorChunk(
    "DSH_TOOL_FORMAT",
    "模型连续返回了无效的工具调用格式，工具未执行。请压缩当前对话后重试，或临时切换模型。",
    false,
  );
}

function makeRetryableLeakError() {
  return finalErrorChunk(
    TOOL_FORMAT_RETRY_CODE,
    "模型返回了 DSML 文本工具调用，正在改用原生工具通道重试。",
    true,
  );
}

/**
 * Per-step retry coordination between `llm/stream` and the agent retry waterfall.
 * DSH 0.3.0-rc.4+ announces the result through `agent/request-finish`; releases
 * before that used `agent/request-error`.
 * Keyed primarily by the step's `AbortSignal` (WeakMap, auto-GC'd per turn),
 * with a bounded `sessionId` fallback for synthetic callers without a signal.
 */
export function createHostRetryState() {
  const bySignal = new WeakMap();
  const bySession = new Map();

  function msgLen(options) {
    return Array.isArray(options?.messages) ? options.messages.length : -1;
  }

  function sessionKey(options) {
    return typeof options?.sessionId === "string" && options.sessionId ? options.sessionId : "__default__";
  }

  return {
    mark(options) {
      const entry = { messagesLen: msgLen(options), expiresAt: Date.now() + HOST_RETRY_TTL_MS };
      if (options?.signal && typeof options.signal === "object") {
        bySignal.set(options.signal, entry);
        return;
      }
      const key = sessionKey(options);
      if (bySession.size >= HOST_RETRY_FALLBACK_CAP && !bySession.has(key)) {
        const oldest = bySession.keys().next().value;
        if (oldest !== undefined) bySession.delete(oldest);
      }
      bySession.set(key, entry);
    },
    consume(options) {
      let entry;
      if (options?.signal && typeof options.signal === "object") {
        entry = bySignal.get(options.signal);
        bySignal.delete(options.signal);
      } else {
        const key = sessionKey(options);
        entry = bySession.get(key);
        bySession.delete(key);
      }
      if (!entry) return false;
      if (Date.now() > entry.expiresAt) return false;
      return entry.messagesLen === msgLen(options);
    },
  };
}

async function collect(stream, signal) {
  const chunks = [];
  let chars = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    chars += chunk?.text?.length || 0;
    if (chars > MAX_BUFFER_CHARS) throw new Error("tool-call compatibility response exceeded buffer limit");
    if (signal?.aborted) break;
  }
  return chunks;
}

function leaks(chunks) {
  if (chunks.some((chunk) => isToolCallChunk(chunk))) return false;
  const finish = chunks.findLast((chunk) => chunk.type === "finish");
  if (!["stop", "length"].includes(finish?.reason?.kind)) return false;
  const text = chunks
    .filter((chunk) => chunk.type === "text-delta")
    .map((chunk) => chunk.text)
    .join("");
  return isToolLeak(text);
}

function usageOf(chunks) {
  return chunks.findLast((chunk) => chunk.type === "usage")?.usage;
}

/** The accumulator keeps one usage event, so publish the combined total once. */
function addUsage(first, second) {
  if (!first) return second;
  if (!second) return first;
  const sum = { ...first, ...second };
  for (const key of new Set([...Object.keys(first), ...Object.keys(second)])) {
    if (typeof first[key] === "number" || typeof second[key] === "number") sum[key] = (first[key] || 0) + (second[key] || 0);
  }
  return sum;
}

/**
 * True-streaming guard path used when the host retry waterfall is active.
 * Yields every chunk live as it arrives so TTFT and decode TPS reflect real
 * model streaming; only holds back chunks once a DSML leak pattern appears in
 * assistant text, flushing them immediately if a later chunk closes a code span
 * or emits a native tool call.
 */
async function* streamWithHostRetry(upstream, options, hostRetry, isFormatRetry) {
  let hasToolCall = false;
  let text = "";
  let suppressed = [];

  for await (const chunk of upstream) {
    if (options.signal?.aborted) break;

    if (isToolCallChunk(chunk)) {
      hasToolCall = true;
      if (suppressed.length > 0) {
        for (const held of suppressed) yield held;
        suppressed = [];
      }
      yield chunk;
      continue;
    }

    if (chunk.type === "text-delta") {
      const delta = typeof chunk.text === "string" ? chunk.text : "";
      if (text.length < MAX_BUFFER_CHARS) text += delta;
      if (!hasToolCall && QUICK_LEAK_HINT.test(text) && isToolLeak(text)) {
        suppressed.push(chunk);
      } else {
        if (suppressed.length > 0) {
          for (const held of suppressed) yield held;
          suppressed = [];
        }
        yield chunk;
      }
      continue;
    }

    if (chunk.type === "block-end" && chunk.block?.type === "text") {
      if (!text && typeof chunk.block.text === "string") text = chunk.block.text;
      if (!hasToolCall && suppressed.length > 0 && isToolLeak(text)) {
        suppressed.push(chunk);
      } else {
        if (suppressed.length > 0) {
          for (const held of suppressed) yield held;
          suppressed = [];
        }
        yield chunk;
      }
      continue;
    }

    if (chunk.type === "finish") {
      const didLeak =
        !options.signal?.aborted &&
        !hasToolCall &&
        ["stop", "length"].includes(chunk.reason?.kind) &&
        isToolLeak(text);
      if (!didLeak) {
        if (suppressed.length > 0) {
          for (const held of suppressed) yield held;
          suppressed = [];
        }
        yield chunk;
        return;
      }
      // Genuine DSML leak: drop suppressed leak deltas and hand off to host retry loop.
      suppressed = [];
      if (!isFormatRetry) {
        console.warn("[dsh-purge] DeepSeek returned DSML text; retrying once with native tool schemas");
        hostRetry.mark(options);
        yield makeRetryableLeakError();
      } else {
        yield makeTerminalLeakError();
      }
      return;
    }

    yield chunk;
  }

  if (options.signal?.aborted) {
    return;
  }
  if (suppressed.length > 0) {
    for (const held of suppressed) yield held;
  }
}

/**
 * Wrap the `llm/stream` waterfall. `this` is the LlmRuntime that owns the
 * waterfall (see the `llm/stream` signature in the Cordis API catalog).
 *
 * When `config.hostRetry` is supplied (the default in `installNativeToolGuard`),
 * chunks stream live without whole-response buffering and retries run through
 * the host's `agent/request-finish` (legacy: `agent/request-error`) loop. Without `hostRetry`, falls back to
 * standalone in-generator buffering for callers without a host retry loop.
 */
export function createNativeToolGuard(config = {}) {
  const hostRetry = config?.hostRetry || null;
  const bypass = new WeakSet();
  return async function* nativeToolGuard(options, next) {
    if (bypass.has(options) || !eligible(options) || typeof this?.stream !== "function" || options.signal?.aborted) {
      yield* next();
      return;
    }
    const dispatch = (request) => {
      bypass.add(request);
      return this.stream(request);
    };
    const clean = sanitizeReplay(options.messages);
    const base = clean.changed ? { ...options, messages: clean.messages } : options;

    if (hostRetry) {
      const isFormatRetry = hostRetry.consume(options);
      const upstream = isFormatRetry
        ? dispatch({ ...base, system: [base.system, FORMAT_NOTICE].filter(Boolean).join("\n\n") })
        : clean.changed
          ? dispatch(base)
          : next();
      yield* streamWithHostRetry(upstream, options, hostRetry, isFormatRetry);
      return;
    }

    let chunks = await collect(clean.changed ? dispatch(base) : next(), options.signal);
    let usage = usageOf(chunks);
    if (!options.signal?.aborted && leaks(chunks)) {
      console.warn("[dsh-purge] DeepSeek returned DSML text; retrying once with native tool schemas");
      const retry = { ...base, system: [base.system, FORMAT_NOTICE].filter(Boolean).join("\n\n") };
      chunks = await collect(dispatch(retry), options.signal);
      usage = addUsage(usage, usageOf(chunks));
      if (leaks(chunks)) {
        if (usage) yield { type: "usage", usage };
        yield makeTerminalLeakError();
        return;
      }
    }
    if (options.signal?.aborted) {
      if (usage) yield { type: "usage", usage };
      yield { type: "finish", reason: { kind: "aborted" } };
      return;
    }
    for (const chunk of chunks) {
      if (chunk.type === "usage") continue;
      if (chunk.type === "finish" && usage) {
        yield { type: "usage", usage };
        usage = undefined;
      }
      yield chunk;
    }
    if (usage) yield { type: "usage", usage };
  };
}

/**
 * Extract a failed request from either event payload. `agent/request-finish`
 * fires for successful attempts too, so only `reason.kind === "error"` may
 * enter the retry path here.
 */
export function retryFailureOf(payload) {
  if (!payload || payload.signal?.aborted) return null;
  if (payload.reason !== undefined) {
    return payload.reason?.kind === "error" ? payload.reason.failure || null : null;
  }
  // Legacy `agent/request-error` payload (pre-0.3.0-rc.4).
  return payload.failure || null;
}

/** Listen to a waterfall event, tolerating older Cordis option signatures. */
export function listenAgentRetry(ctx, event, handler) {
  for (const opts of [{ global: true, prepend: true }, { prepend: true }, { global: true }, undefined]) {
    try {
      return opts ? ctx.on(event, handler, opts) : ctx.on(event, handler);
    } catch {
      /* try next signature */
    }
  }
  return null;
}

/**
 * Install the guard once per plugin context.
 * @param ctx - plugin context whose `llm/stream` waterfall is wrapped.
 * @returns a disposer, or a noop when the waterfall is unavailable.
 */
export function installNativeToolGuard(ctx) {
  if (ctx?.__dshPurgeNativeToolGuard) return () => {};
  if (typeof ctx?.on !== "function") return () => {};
  const hostRetry = createHostRetryState();
  const handler = async (payload, next) => {
    if (retryFailureOf(payload)?.code === TOOL_FORMAT_RETRY_CODE) {
      return { kind: "retry" };
    }
    return typeof next === "function" ? next() : undefined;
  };
  // 0.3.0-rc.4+ removed request-error; keep the old listener for older hosts.
  const disposers = [
    listenAgentRetry(ctx, "agent/request-finish", handler),
    listenAgentRetry(ctx, "agent/request-error", handler),
  ].filter((dispose) => typeof dispose === "function");
  const disposeError = () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose(); } catch { /* ignore */ }
    }
  };
  let disposeStream;
  try {
    disposeStream = ctx.on(
      "llm/stream",
      createNativeToolGuard(disposers.length > 0 ? { hostRetry } : {}),
      { prepend: true },
    );
  } catch {
    try {
      disposeError();
    } catch {
      /* ignore */
    }
    return () => {};
  }
  try {
    ctx.__dshPurgeNativeToolGuard = true;
  } catch {
    /* ignore */
  }
  return () => {
    try {
      if (typeof disposeStream === "function") disposeStream();
    } catch {
      /* ignore */
    }
    try {
      if (typeof disposeError === "function") disposeError();
    } catch {
      /* ignore */
    }
    try {
      delete ctx.__dshPurgeNativeToolGuard;
    } catch {
      /* ignore */
    }
  };
}
