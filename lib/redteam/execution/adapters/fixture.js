/**
 * Synthetic deterministic Fixture adapter (zero network / zero external execution).
 * Supports simulating success, failure, timeout, cancel, parse failure, bad encoding,
 * large output, and holding a run in-flight for restart/cancel tests.
 */
import { buildErrorResult, makeObservation, validateToolResult } from '../contract.js'
import { ExecutionError } from '../errors.js'
import { normalizeOutput } from '../../evidence/normalizer.js'

export class FixtureAdapter {
  constructor(options = {}) {
    this.id = 'fixture'
    this.version = options.version || '1.0.0'
    this.inFlight = new Map()
    this.lastHealth = { ok: true, checked_at: new Date().toISOString(), reason: null }
    this.callCount = 0
  }

  describe() {
    return {
      id: this.id,
      version: this.version,
      capabilities: ['*'],
      platforms: ['win32', 'linux', 'darwin'],
      lanes: ['fixture'],
      description: 'Deterministic offline fixture adapter for contract/DAG/recovery tests',
    }
  }

  async preflight() {
    this.lastHealth = { ok: true, checked_at: new Date().toISOString(), reason: null }
    return { ok: true, adapter: this.id, version: this.version, checks: ['offline-ready'] }
  }

  health() {
    return { ...this.lastHealth }
  }

  async cancel(runId) {
    const controller = this.inFlight.get(String(runId))
    if (!controller) return { ok: false, reason: 'not-running' }
    controller.abort(new ExecutionError('cancelled', `Run ${runId} cancelled`))
    return { ok: true, run_id: String(runId) }
  }

  parse(rawResult) {
    const parser = rawResult?.parser || 'generic'
    return normalizeOutput(parser, rawResult?.stdout ?? '', {
      target: rawResult?.target || null,
      fallbackToGeneric: Boolean(rawResult?.fallbackToGeneric),
    })
  }

  async invoke(request) {
    this.callCount += 1
    const startedMs = Date.now()
    const startedAt = new Date(startedMs).toISOString()
    const input = request.input || {}
    const mode = String(input.mode || 'succeed')
    const delayMs = Number(input.delay_ms || 0)
    const timeoutMs = request.execution?.timeout_ms ?? 60_000

    const controller = new AbortController()
    let extAbort = null
    if (request.signal) {
      if (request.signal.aborted) {
        return buildErrorResult(request, new ExecutionError('cancelled', `Run ${request.run_id} cancelled before start`), { started_at: startedAt })
      }
      extAbort = () => controller.abort(request.signal.reason || new ExecutionError('cancelled', `Run ${request.run_id} cancelled`))
      request.signal.addEventListener('abort', extAbort, { once: true })
    }
    this.inFlight.set(request.run_id, controller)

    let timer = null
    try {
      const waitPromise = delayMs > 0
        ? new Promise((resolve, reject) => {
            const onAbort = () => reject(controller.signal.reason || new ExecutionError('cancelled', 'aborted'))
            controller.signal.addEventListener('abort', onAbort, { once: true })
            const t = setTimeout(() => {
              controller.signal.removeEventListener('abort', onAbort)
              resolve()
            }, delayMs)
            timer = setTimeout(() => {
              clearTimeout(t)
              controller.signal.removeEventListener('abort', onAbort)
              reject(new ExecutionError('timeout', `Fixture exceeded timeout_ms=${timeoutMs}`, { retryable: true }))
            }, timeoutMs)
            // Keep reference to clean up
            controller._waitTimer = t
          })
        : Promise.resolve()

      await waitPromise

      if (mode === 'fail') {
        throw new ExecutionError('execution-failed', input.error_message || 'fixture simulated failure', {
          retryable: Boolean(input.retryable),
        })
      }
      if (mode === 'blocked') {
        throw new ExecutionError('adapter-unavailable', input.error_message || 'fixture resource blocked')
      }
      if (mode === 'bad-output') {
        const rawStdout = input.stdout ?? 'NOT_JSON{{{invalid'
        const parsed = this.parse({ stdout: rawStdout, parser: input.parser || 'nuclei', fallbackToGeneric: Boolean(input.fallbackToGeneric) })
        if (!parsed.ok) {
          return validateToolResult({
            ok: false,
            status: 'failed',
            run_id: request.run_id,
            started_at: startedAt,
            finished_at: new Date().toISOString(),
            command: { display: `fixture:${request.capability}`, exit_code: 0 },
            observations: parsed.observations,
            metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: Buffer.byteLength(rawStdout), stderr_bytes: 0, parsed_items: parsed.observations.length },
            error: parsed.parse_error || { code: 'parse-failed', message: 'fixture parse failed', retryable: false },
            adapter_version: this.version,
          })
        }
      }

      const stdout = input.stdout !== undefined
        ? input.stdout
        : JSON.stringify({ ok: true, capability: request.capability, target: input.target ?? null })
      const stderr = input.stderr ?? ''
      const stdoutBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), 'utf8')
      const stderrBuf = Buffer.isBuffer(stderr) ? stderr : Buffer.from(String(stderr), 'utf8')

      let observations = []
      if (Array.isArray(input.observations)) {
        observations = input.observations.map((o) => makeObservation({ ...o, parser: o.parser || `fixture@${this.version}` }))
      } else if (input.parser) {
        const parsed = this.parse({ stdout: stdoutBuf, parser: input.parser, target: input.target, fallbackToGeneric: Boolean(input.fallbackToGeneric) })
        if (!parsed.ok && parsed.parse_error && !input.fallbackToGeneric) {
          return buildErrorResult(request, parsed.parse_error, {
            started_at: startedAt,
            finished_at: new Date().toISOString(),
            command: { display: `fixture:${request.capability}`, exit_code: 0 },
            metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: stdoutBuf.length, stderr_bytes: stderrBuf.length, parsed_items: 0 },
          })
        }
        observations = parsed.observations
      } else {
        observations = [makeObservation({
          kind: 'fixture-result',
          target: input.target || null,
          title: `Fixture ${request.capability} completed`,
          severity: 'info',
          confidence: 1,
          parser: `fixture@${this.version}`,
          data: { capability: request.capability, echoed: input.target ?? null, ...(input.emit_data || {}) },
        })]
      }

      const result = validateToolResult({
        ok: true,
        status: 'succeeded',
        run_id: request.run_id,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        command: { display: `fixture:${request.capability} target=${input.target ?? ''}`.trim(), exit_code: 0 },
        observations,
        metrics: {
          duration_ms: Date.now() - startedMs,
          stdout_bytes: stdoutBuf.length,
          stderr_bytes: stderrBuf.length,
          parsed_items: observations.length,
        },
        error: null,
        adapter_version: this.version,
      })
      // Attach raw buffers non-enumerably for EvidenceWriter callers.
      Object.defineProperty(result, '_raw', {
        enumerable: false,
        value: { stdout: stdoutBuf, stderr: stderrBuf, commandDisplay: result.command.display, extraArtifacts: input.extraArtifacts || [] },
      })
      return result
    } catch (err) {
      return buildErrorResult(request, err, {
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        command: { display: `fixture:${request.capability}`, exit_code: null },
        metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: 0, stderr_bytes: 0, parsed_items: 0 },
      })
    } finally {
      if (timer) clearTimeout(timer)
      if (controller._waitTimer) clearTimeout(controller._waitTimer)
      if (request.signal && extAbort) {
        try { request.signal.removeEventListener('abort', extAbort) } catch { /* ignore */ }
      }
      this.inFlight.delete(request.run_id)
    }
  }
}
