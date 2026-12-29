// Session working directory → prompt variable compatibility.
//
// DSH 0.2.2-rc.3 moved the working directory out of prompt variables and into
// the `workingDirectory` service, so the host stopped registering `{{cwd}}`.
// dsh-purge still writes `{{cwd}}` into prompt text (personaSuffix, prompt
// sections), and dsh-system-prompt *throws* on an unregistered reference:
//
//   unknown prompt variable "{{cwd}}" in section "..."; registered variables: ...
//
// That throw used to be swallowed by the assemble guard, which returned an
// empty assembly — every tool schema disappeared and the model then wrote
// DSML tool calls as ordinary text.
//
// This module supplies `cwd` through the `system-prompt/assemble` waterfall
// instead of registering it in the prompt-variable registry:
//   * <= 0.2.0   : agent-loop registers `cwd` itself. Registering again here
//                  (as this compat used to do) made the host's required
//                  agent-loop plugin die with
//                  `prompt variable "cwd" is already registered` — the
//                  duplicate throw is NOT caught by our try/catch, it surfaces
//                  inside the host plugin's constructor.
//   * 0.2.2-rc.3+: the host stopped registering `cwd`; this waterfall fills
//                  `assembly.variables.cwd` from the `workingDirectory`
//                  service only when the host left it unset.
// Filling after the host's providers also never shadows a host value.

const CWD_VARIABLE = "cwd";

/**
 * Read a service without declaring it in `inject`.
 * Official idiom: `ctx.reflect.get("launchEnvironment")` in dsh-experimental-liveshare.
 * Returns undefined when the service is absent (older releases) or inactive.
 */
function readService(ctx, name) {
  try {
    return ctx?.reflect?.get?.(name);
  } catch {
    return undefined;
  }
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

/**
 * Resolve the current working directory for one assembly.
 *
 * Never throws and always returns a string: the provider runs inside the
 * `system-prompt/assemble` pipeline, where a throw costs the whole assembly.
 *
 * @param ctx - plugin context, used only to reach the service.
 * @param context - the assembly scope (`{ agent, scope, signal }`).
 * @returns the effective absolute directory, or a last-resort fallback.
 */
export function readWorkingDirectory(ctx, context = {}) {
  const agent = context?.agent;
  const session = agent?.session ?? context?.session;
  const directory = readService(ctx, "workingDirectory");

  // Authoritative: the service tracks durable `cd` changes for this session.
  if (session !== undefined && session !== null && typeof directory?.get === "function") {
    try {
      const current = directory.get(session);
      if (typeof current === "string" && current.length > 0) return current;
    } catch {
      /* fall through to the header copy */
    }
  }

  const fromHeader = session?.header?.cwd;
  const fallback = firstNonEmptyString(
    fromHeader,
    directory?.defaultDirectory,
    (() => {
      try {
        return process.cwd();
      } catch {
        return "";
      }
    })(),
  );
  return fallback || ".";
}

/**
 * Provide the `cwd` prompt variable for hosts that stopped providing it.
 *
 * Never writes to the prompt-variable registry: the host's own `cwd`
 * provider (old releases) stays authoritative and cannot collide with ours.
 * Only assemblies whose `variables.cwd` is still `undefined` after the
 * host's providers run get the fallback value from {@link readWorkingDirectory}.
 *
 * @param ctx - plugin context used to reach the assembly waterfall.
 * @returns a disposer (noop when no waterfall listener was installed).
 */
export function installWorkingDirectoryVariable(ctx) {
  if (ctx?.__dshPurgeCwdVariable) return () => {};
  if (typeof ctx?.on !== "function") return () => {};
  let dispose;
  try {
    dispose = ctx.on("system-prompt/assemble", async (assembly, context, next) => {
      const fill = (target) => {
        try {
          if (!target || !target.variables || target.variables.cwd !== undefined) return;
          target.variables.cwd = readWorkingDirectory(ctx, context);
        } catch {
          /* never break the assembly pipeline */
        }
      };
      fill(assembly);
      const transformed = await next();
      fill(transformed);
      return transformed;
    });
  } catch {
    return () => {};
  }
  if (typeof dispose !== "function") return () => {};
  try {
    ctx.__dshPurgeCwdVariable = true;
  } catch {
    /* ignore */
  }
  return () => {
    try {
      dispose();
    } catch {
      /* ignore */
    }
    try {
      delete ctx.__dshPurgeCwdVariable;
    } catch {
      /* ignore */
    }
  };
}

export { CWD_VARIABLE };
