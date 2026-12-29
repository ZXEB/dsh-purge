/**
 * CLI tool adapter:
 * - argv array ONLY (never shell interpolation)
 * - pre-registered command specs enforced (cannot override binary with arbitrary curl/nmap)
 * - minimal env allowlist + explicit env_refs injection
 * - streaming raw stdout/stderr to disk files (full SHA-256 preserved; max_output_bytes bounds preview only)
 * - no `timer` TDZ on synchronous spawn throw; SIGTERM -> SIGKILL grace escalation
 * - strict `if (!parsed.ok)` check so partial parse failures never report success
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildErrorResult, validateToolResult } from '../contract.js'
import { ExecutionError, buildMinimalEnv, redactCommandDisplay } from '../errors.js'
import { enforceEgressPolicy } from '../router.js'
import { normalizeOutput } from '../../evidence/normalizer.js'

function whichBinary(command) {
  if (!command) return null
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return fs.existsSync(command) ? command : null
  }
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')
    : ['']
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + (process.platform === 'win32' && !path.extname(command) ? ext : ''))
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return null
}

function killProcessTree(child, signal = 'SIGTERM') {
  if (!child || child.killed) return
  try {
    if (process.platform === 'win32' && signal === 'SIGKILL' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
      return
    }
  } catch { /* fall back */ }
  try { child.kill(signal) } catch { /* ignore */ }
}

function readPreview(filePath, maxBytes) {
  const st = fs.statSync(filePath)
  const take = Math.min(st.size, maxBytes)
  const buf = Buffer.allocUnsafe(take)
  const fd = fs.openSync(filePath, 'r')
  try {
    if (take > 0) fs.readSync(fd, buf, 0, take, 0)
  } finally {
    fs.closeSync(fd)
  }
  return {
    text: take < st.size
      ? `${buf.toString('utf8')}\n...[truncated: ${st.size - take} bytes omitted; full output preserved in artifact]`
      : buf.toString('utf8'),
    truncated: take < st.size,
    total_bytes: st.size,
    shown_bytes: take,
  }
}

export class CliAdapter {
  constructor(options = {}) {
    this.id = 'cli'
    this.version = options.version || '1.1.0'
    this.commands = options.commands || {}
    this.allowArbitraryBinary = Boolean(options.allowArbitraryBinary)
    this.killGraceMs = Number.isFinite(Number(options.killGraceMs)) ? Number(options.killGraceMs) : 250
    this.sourceEnv = options.env || process.env
    this.inFlight = new Map()
    this.lastHealth = { ok: true, checked_at: null, reason: 'not-preflighted' }
  }

  describe() {
    return {
      id: this.id,
      version: this.version,
      capabilities: Object.keys(this.commands).length > 0 ? Object.keys(this.commands) : ['evidence.parse', 'recon.passive-dns'],
      platforms: ['win32', 'linux', 'darwin'],
      lanes: ['local-passive', 'sandbox'],
      description: 'Allowlisted argv-only CLI adapter with streaming raw capture and minimal env',
    }
  }

  async preflight(context = {}) {
    const bin = context.binary || Object.values(this.commands)[0]?.binary || null
    const found = bin ? whichBinary(bin) : null
    const ok = bin ? Boolean(found) : true
    this.lastHealth = {
      ok,
      checked_at: new Date().toISOString(),
      reason: ok ? null : `binary-not-found:${bin}`,
    }
    return { ok, adapter: this.id, version: this.version, binary: bin, resolved_path: found }
  }

  health() {
    return { ...this.lastHealth }
  }

  parse(rawResult) {
    return normalizeOutput(rawResult?.parser || 'generic', rawResult?.stdout ?? '', {
      target: rawResult?.target || null,
      fallbackToGeneric: Boolean(rawResult?.fallbackToGeneric),
    })
  }

  async cancel(runId) {
    const proc = this.inFlight.get(String(runId))
    if (!proc) return { ok: false, reason: 'not-running' }
    proc.cancelled = true
    killProcessTree(proc.child, 'SIGTERM')
    if (!proc.killTimer) {
      proc.killTimer = setTimeout(() => killProcessTree(proc.child, 'SIGKILL'), this.killGraceMs)
    }
    return { ok: true, run_id: String(runId) }
  }

  async invoke(request) {
    const startedMs = Date.now()
    const startedAt = new Date(startedMs).toISOString()
    const input = request.input || {}
    const spec = this.commands[request.capability] || null

    if (input.binary && spec && input.binary !== spec.binary) {
      return buildErrorResult(request, new ExecutionError(
        'egress-violation',
        `Overriding registered binary for capability "${request.capability}" is forbidden`,
      ), { started_at: startedAt })
    }
    if (input.binary && !spec && !this.allowArbitraryBinary) {
      return buildErrorResult(request, new ExecutionError(
        'egress-violation',
        `Unregistered CLI binary "${input.binary}" is forbidden (register command spec explicitly)`,
      ), { started_at: startedAt })
    }

    const binary = spec?.binary || input.binary
    try {
      enforceEgressPolicy({ capability: request.capability, lane: request.execution.lane, binary })
    } catch (err) {
      return buildErrorResult(request, err, { started_at: startedAt })
    }
    if (!binary || typeof binary !== 'string') {
      return buildErrorResult(request, new ExecutionError('invalid-input', 'CLI request requires registered command spec or input.binary'), { started_at: startedAt })
    }
    if (spec?.lane && request.execution.lane !== spec.lane) {
      return buildErrorResult(request, new ExecutionError(
        'egress-violation',
        `Capability "${request.capability}" requires lane "${spec.lane}", got "${request.execution.lane}"`,
      ), { started_at: startedAt })
    }

    if (Array.isArray(input.args) === false && input.args !== undefined) {
      return buildErrorResult(request, new ExecutionError('invalid-input', 'CLI request.input.args must be an array (shell strings are forbidden)'), { started_at: startedAt })
    }
    const args = [...(spec?.defaultArgs || []), ...(input.args || []).map((a) => String(a))]
    const envRefKeys = request.context?.env_refs || []
    const env = buildMinimalEnv(envRefKeys, this.sourceEnv)
    const commandDisplay = redactCommandDisplay(binary, args, envRefKeys)
    const maxPreviewBytes = request.execution?.max_output_bytes || 1_048_576
    const timeoutMs = request.execution?.timeout_ms || 60_000

    const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-'))
    const stdoutFile = path.join(spoolDir, 'stdout.bin')
    const stderrFile = path.join(spoolDir, 'stderr.bin')

    return new Promise((resolve) => {
      // Declare timers & streams BEFORE finish() to avoid TDZ or premature rmSync ENOENT.
      let timer = null
      let killTimer = null
      let timedOut = false
      let settled = false
      let entry = null
      let abortListener = null
      let stdoutStream = null
      let stderrStream = null

      const finish = (res, keepSpool = false) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        if (entry?.killTimer) clearTimeout(entry.killTimer)
        if (request.signal && abortListener) {
          try { request.signal.removeEventListener('abort', abortListener) } catch { /* ignore */ }
        }
        this.inFlight.delete(request.run_id)
        if (keepSpool) {
          resolve(res)
          return
        }
        const closeAndClean = () => {
          try { fs.rmSync(spoolDir, { recursive: true, force: true }) } catch { /* ignore */ }
          resolve(res)
        }
        if (stdoutStream || stderrStream) {
          Promise.all([
            stdoutStream ? new Promise((r) => stdoutStream.end(r)) : Promise.resolve(),
            stderrStream ? new Promise((r) => stderrStream.end(r)) : Promise.resolve(),
          ]).then(closeAndClean)
        } else {
          closeAndClean()
        }
      }

      if (request.signal?.aborted) {
        return finish(buildErrorResult(request, new ExecutionError('cancelled', 'Aborted before spawn'), {
          started_at: startedAt,
          command: { display: commandDisplay, exit_code: null },
        }))
      }

      let child
      try {
        child = spawn(binary, args, {
          cwd: request.context?.workdir || undefined,
          env,
          shell: false,
          windowsHide: true,
        })
      } catch (err) {
        return finish(buildErrorResult(request, new ExecutionError('adapter-unavailable', err.message, { cause: err }), {
          started_at: startedAt,
          command: { display: commandDisplay, exit_code: null },
        }))
      }

      stdoutStream = fs.createWriteStream(stdoutFile)
      stderrStream = fs.createWriteStream(stderrFile)

      entry = { child, cancelled: false, killTimer: null }
      this.inFlight.set(request.run_id, entry)

      if (request.signal) {
        abortListener = () => {
          entry.cancelled = true
          killProcessTree(child, 'SIGTERM')
          if (!killTimer) killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), this.killGraceMs)
        }
        request.signal.addEventListener('abort', abortListener, { once: true })
      }

      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child, 'SIGTERM')
        killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), this.killGraceMs)
      }, timeoutMs)

      child.stdout?.pipe(stdoutStream, { end: false })
      child.stderr?.pipe(stderrStream, { end: false })

      child.on('error', (err) => {
        finish(buildErrorResult(request, new ExecutionError('adapter-unavailable', err.message, { cause: err }), {
          started_at: startedAt,
          command: { display: commandDisplay, exit_code: null },
          metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: 0, stderr_bytes: 0, parsed_items: 0 },
        }))
      })

      child.on('close', (code) => {
        const waitStreams = Promise.all([
          new Promise((r) => { stdoutStream.end(r) }),
          new Promise((r) => { stderrStream.end(r) }),
        ])
        waitStreams.then(() => {
          const stdoutBytes = fs.existsSync(stdoutFile) ? fs.statSync(stdoutFile).size : 0
          const stderrBytes = fs.existsSync(stderrFile) ? fs.statSync(stderrFile).size : 0
          const preview = stdoutBytes > 0 ? readPreview(stdoutFile, maxPreviewBytes) : { text: '', truncated: false, total_bytes: 0, shown_bytes: 0 }
          const finishedAt = new Date().toISOString()

          const attachRaw = (obj) => {
            Object.defineProperty(obj, '_raw', {
              enumerable: false,
              value: { stdoutFile, stderrFile, spoolDir, commandDisplay },
            })
            return obj
          }

          if (timedOut) {
            return finish(attachRaw(buildErrorResult(request, new ExecutionError('timeout', `CLI exceeded timeout_ms=${timeoutMs}`, { retryable: true }), {
              started_at: startedAt,
              finished_at: finishedAt,
              command: { display: commandDisplay, exit_code: code },
              preview,
              metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes, parsed_items: 0, preview_truncated: preview.truncated },
            })), true)
          }
          if (entry.cancelled) {
            return finish(attachRaw(buildErrorResult(request, new ExecutionError('cancelled', `CLI run ${request.run_id} cancelled`), {
              started_at: startedAt,
              finished_at: finishedAt,
              command: { display: commandDisplay, exit_code: code },
              preview,
              metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes, parsed_items: 0, preview_truncated: preview.truncated },
            })), true)
          }
          if (code !== 0) {
            return finish(attachRaw(buildErrorResult(request, new ExecutionError('execution-failed', `CLI exited with code ${code}`, { retryable: false }), {
              started_at: startedAt,
              finished_at: finishedAt,
              command: { display: commandDisplay, exit_code: code },
              preview,
              metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes, parsed_items: 0, preview_truncated: preview.truncated },
            })), true)
          }

          const parserName = input.parser || spec?.parser || 'generic'
          const rawForParse = stdoutBytes <= 16 * 1024 * 1024 ? fs.readFileSync(stdoutFile) : Buffer.from(preview.text, 'utf8')
          const parsed = this.parse({
            stdout: rawForParse,
            parser: parserName,
            target: input.target || null,
            fallbackToGeneric: Boolean(input.fallbackToGeneric),
          })
          // Strict check: any !parsed.ok fails cleanly, preserving candidate observations & raw artifact.
          if (!parsed.ok) {
            return finish(attachRaw(buildErrorResult(request, parsed.parse_error || new ExecutionError('parse-failed', `Parser ${parserName} failed`), {
              started_at: startedAt,
              finished_at: finishedAt,
              command: { display: commandDisplay, exit_code: code },
              observations: parsed.observations || [],
              preview,
              metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes, parsed_items: (parsed.observations || []).length, preview_truncated: preview.truncated },
            })), true)
          }

          return finish(attachRaw(validateToolResult({
            ok: true,
            status: 'succeeded',
            run_id: request.run_id,
            started_at: startedAt,
            finished_at: finishedAt,
            command: { display: commandDisplay, exit_code: 0 },
            observations: parsed.observations,
            preview,
            metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes, parsed_items: parsed.observations.length, preview_truncated: preview.truncated },
            error: null,
            adapter_version: this.version,
          })), true)
        })
      })
    })
  }
}
