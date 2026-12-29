/**
 * VPS remote execution adapter (`vps-active` lane).
 * Supports real SSH argv streaming runner gated explicitly by `allowRealExec: true`
 * (or injected mock runner in tests). Always streams stdout/stderr to disk files so
 * huge remote outputs never blow Host memory and SHA-256 covers the complete raw output.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildErrorResult, validateToolResult } from '../contract.js'
import { ExecutionError, buildMinimalEnv, redactCommandDisplay } from '../errors.js'
import { normalizeOutput } from '../../evidence/normalizer.js'
import { parseVpsEndpoint } from './vps-endpoint.js'

function shellQuotePosix(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`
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

export function createRealSshRunner({ sshBinary = 'ssh', killGraceMs = 250 } = {}) {
  return async ({ sshArgs, timeoutMs, signal, stdoutFile, stderrFile }) => new Promise((resolve, reject) => {
    let timer = null
    let killTimer = null
    let timedOut = false
    let cancelled = false
    let settled = false
    let abortListener = null
    const outStream = fs.createWriteStream(stdoutFile)
    const errStream = fs.createWriteStream(stderrFile)

    const done = (err, val) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (signal && abortListener) {
        try { signal.removeEventListener('abort', abortListener) } catch { /* ignore */ }
      }
      Promise.all([
        new Promise((r) => outStream.end(r)),
        new Promise((r) => errStream.end(r)),
      ]).then(() => (err ? reject(err) : resolve(val)))
    }

    let child
    try {
      child = spawn(sshBinary, sshArgs, { shell: false, windowsHide: true, env: buildMinimalEnv([], process.env) })
    } catch (err) {
      return done(new ExecutionError('adapter-unavailable', err.message, { cause: err }))
    }

    if (signal) {
      abortListener = () => {
        cancelled = true
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, killGraceMs)
      }
      signal.addEventListener('abort', abortListener, { once: true })
    }
    timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, killGraceMs)
    }, timeoutMs)

    child.stdout?.pipe(outStream, { end: false })
    child.stderr?.pipe(errStream, { end: false })
    child.on('error', (err) => done(new ExecutionError('adapter-unavailable', err.message, { cause: err })))
    child.on('close', (code) => {
      if (timedOut) return done(new ExecutionError('timeout', `SSH exceeded timeout_ms=${timeoutMs}`, { retryable: true }))
      if (cancelled) return done(new ExecutionError('cancelled', 'SSH run cancelled'))
      done(null, { exitCode: Number(code ?? 0), stdoutFile, stderrFile })
    })
  })
}

export class VpsAdapter {
  constructor(options = {}) {
    this.id = 'vps'
    this.version = options.version || '1.1.1'
    const parsed = parseVpsEndpoint(options.host, options.user || null, options.port || 22)
    this.host = parsed.host
    this.user = options.user || parsed.user || null
    this.port = Number(parsed.port) || 22
    this.identityFile = options.identityFile || null
    this.allowRealExec = Boolean(options.allowRealExec)
    this.runner = typeof options.runner === 'function'
      ? options.runner
      : (this.allowRealExec && this.host ? createRealSshRunner({ sshBinary: options.sshBinary || 'ssh' }) : null)
    this.inFlight = new Map()
    this.lastHealth = {
      ok: Boolean(this.runner),
      checked_at: null,
      reason: this.runner ? 'configured' : (this.host ? 'real-exec-disabled' : 'vps-not-configured'),
    }
  }

  describe() {
    return {
      id: this.id,
      version: this.version,
      capabilities: [
        'recon.active-scan',
        'web.fingerprint',
        'web.dir-brute',
        'vuln.nuclei-scan',
        'vuln.probe',
        'exploit.verify',
        'internal.fscan',
        'internal.gogo',
        'tunnel.setup',
      ],
      platforms: ['win32', 'linux', 'darwin'],
      lanes: ['vps-active'],
      description: 'Remote SSH execution adapter enforcing vps-active egress with streaming spool capture',
    }
  }

  async preflight() {
    if (!this.host && !this.runner) {
      this.lastHealth = { ok: false, checked_at: new Date().toISOString(), reason: 'vps-not-configured' }
      return { ok: false, adapter: this.id, error: 'vps-not-configured' }
    }
    if (!this.runner) {
      this.lastHealth = { ok: false, checked_at: new Date().toISOString(), reason: 'real-exec-disabled' }
      return { ok: false, adapter: this.id, error: 'real-exec-disabled', host: `${this.user || 'root'}@${this.host}:${this.port}` }
    }
    this.lastHealth = { ok: true, checked_at: new Date().toISOString(), reason: null }
    return {
      ok: true,
      adapter: this.id,
      version: this.version,
      host: this.host ? `${this.user || 'root'}@${this.host}:${this.port}` : 'mock-runner',
      real_exec_enabled: this.allowRealExec,
    }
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
    const ctrl = this.inFlight.get(String(runId))
    if (!ctrl) return { ok: false, reason: 'not-running' }
    ctrl.abort(new ExecutionError('cancelled', `VPS run ${runId} cancelled`))
    return { ok: true, run_id: String(runId) }
  }

  buildSshArgs(remoteArgv = []) {
    const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-p', String(this.port)]
    if (this.identityFile) args.push('-i', String(this.identityFile))
    const dest = this.user ? `${this.user}@${this.host}` : String(this.host)
    args.push(dest, '--', remoteArgv.map(shellQuotePosix).join(' '))
    return args
  }

  async invoke(request) {
    const startedMs = Date.now()
    const startedAt = new Date(startedMs).toISOString()
    if (request.execution.lane !== 'vps-active') {
      return buildErrorResult(request, new ExecutionError(
        'egress-violation',
        `VpsAdapter only executes on lane "vps-active", received "${request.execution.lane}"`,
      ), { started_at: startedAt })
    }
    if (!this.runner && !this.host) {
      return buildErrorResult(request, new ExecutionError('adapter-unavailable', 'VPS host/runner is not configured'), { started_at: startedAt })
    }
    const remoteArgv = request.input?.remote_argv
    if (!Array.isArray(remoteArgv) || remoteArgv.length === 0) {
      return buildErrorResult(request, new ExecutionError('invalid-input', 'VPS request.input.remote_argv must be a non-empty array'), { started_at: startedAt })
    }
    const sshArgs = this.host ? this.buildSshArgs(remoteArgv) : ['--mock-ssh', ...remoteArgv.map(String)]
    const commandDisplay = redactCommandDisplay('ssh', sshArgs, request.context?.env_refs || [])
    if (!this.runner) {
      return buildErrorResult(request, new ExecutionError('adapter-unavailable', 'Real SSH execution disabled; set allowRealExec/REDTEAM_VPS_ENABLED=1 after approval'), {
        started_at: startedAt,
        command: { display: commandDisplay, exit_code: null },
      })
    }

    const controller = new AbortController()
    let abortListener = null
    if (request.signal) {
      if (request.signal.aborted) {
        return buildErrorResult(request, new ExecutionError('cancelled', 'Aborted before VPS call'), { started_at: startedAt, command: { display: commandDisplay, exit_code: null } })
      }
      abortListener = () => controller.abort(request.signal.reason || new ExecutionError('cancelled', 'Cancelled'))
      request.signal.addEventListener('abort', abortListener, { once: true })
    }
    this.inFlight.set(request.run_id, controller)

    const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vps-'))
    const stdoutFile = path.join(spoolDir, 'stdout.bin')
    const stderrFile = path.join(spoolDir, 'stderr.bin')
    const maxPreviewBytes = request.execution?.max_output_bytes || 1_048_576

    try {
      const rawOut = await this.runner({
        sshArgs,
        remoteArgv: remoteArgv.map(String),
        timeoutMs: request.execution.timeout_ms,
        signal: controller.signal,
        stdoutFile,
        stderrFile,
      })

      if (!fs.existsSync(stdoutFile)) {
        fs.writeFileSync(stdoutFile, Buffer.isBuffer(rawOut?.stdout) ? rawOut.stdout : Buffer.from(String(rawOut?.stdout ?? ''), 'utf8'))
      }
      if (!fs.existsSync(stderrFile)) {
        fs.writeFileSync(stderrFile, Buffer.isBuffer(rawOut?.stderr) ? rawOut.stderr : Buffer.from(String(rawOut?.stderr ?? ''), 'utf8'))
      }
      const stdoutBytes = fs.statSync(stdoutFile).size
      const stderrBytes = fs.statSync(stderrFile).size
      const preview = readPreview(stdoutFile, maxPreviewBytes)
      const exitCode = Number(rawOut?.exitCode ?? 0)
      const finishedAt = new Date().toISOString()

      const attachRaw = (obj) => {
        Object.defineProperty(obj, '_raw', { enumerable: false, value: { stdoutFile, stderrFile, spoolDir, commandDisplay } })
        return obj
      }

      if (exitCode !== 0) {
        return attachRaw(buildErrorResult(request, new ExecutionError('execution-failed', `Remote command exited with code ${exitCode}`), {
          started_at: startedAt,
          finished_at: finishedAt,
          command: { display: commandDisplay, exit_code: exitCode },
          preview,
          metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes, parsed_items: 0, preview_truncated: preview.truncated },
        }))
      }

      const rawForParse = stdoutBytes <= 16 * 1024 * 1024 ? fs.readFileSync(stdoutFile) : Buffer.from(preview.text, 'utf8')
      const parsed = this.parse({
        stdout: rawForParse,
        parser: request.input?.parser || 'generic',
        target: request.input?.target || null,
        fallbackToGeneric: Boolean(request.input?.fallbackToGeneric),
      })
      if (!parsed.ok) {
        return attachRaw(buildErrorResult(request, parsed.parse_error || new ExecutionError('parse-failed', 'Remote output parse failed'), {
          started_at: startedAt,
          finished_at: finishedAt,
          command: { display: commandDisplay, exit_code: exitCode },
          observations: parsed.observations || [],
          preview,
          metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes, parsed_items: (parsed.observations || []).length, preview_truncated: preview.truncated },
        }))
      }

      return attachRaw(validateToolResult({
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
      }))
    } catch (err) {
      try { fs.rmSync(spoolDir, { recursive: true, force: true }) } catch { /* ignore */ }
      return buildErrorResult(request, err, { started_at: startedAt, command: { display: commandDisplay, exit_code: null } })
    } finally {
      if (request.signal && abortListener) {
        try { request.signal.removeEventListener('abort', abortListener) } catch { /* ignore */ }
      }
      this.inFlight.delete(request.run_id)
    }
  }
}
