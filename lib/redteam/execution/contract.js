/**
 * Unified Tool Adapter Contract (ToolRequest / ToolResult / Observation).
 * Zero external dependencies — built strictly on node:crypto.
 */
import crypto from 'node:crypto'
import { ExecutionError, normalizeError, redactText } from './errors.js'

export const CONTRACT_VERSION = '1.0.0'
export const LANES = Object.freeze(['fixture', 'local-passive', 'vps-active', 'sandbox'])
export const RESULT_STATUSES = Object.freeze(['succeeded', 'failed', 'blocked', 'timeout', 'cancelled'])
export const ADAPTER_METHODS = Object.freeze([
  'describe',
  'preflight',
  'invoke',
  'parse',
  'cancel',
  'health',
])

export const DEFAULT_TIMEOUT_MS = 60_000
export const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576

/**
 * Deterministic code-point string comparison (matches Go `<` byte/rune order for ASCII/BMP).
 */
export function compareCodePoints(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  if (sa < sb) return -1
  if (sa > sb) return 1
  return 0
}

export function canonicalJson(value) {
  const normalize = (v) => {
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return null
    if (Array.isArray(v)) return v.map(normalize)
    if (v && typeof v === 'object') {
      const out = {}
      for (const k of Object.keys(v).sort(compareCodePoints)) {
        if (v[k] !== undefined) out[k] = normalize(v[k])
      }
      return out
    }
    return v
  }
  return JSON.stringify(normalize(value))
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

export function buildIdempotencyKey({ engagement_id, adapter, adapter_version = '1.0.0', capability, lane, input, env_refs = [] }) {
  const payload = {
    engagement_id: String(engagement_id || ''),
    adapter: String(adapter || ''),
    adapter_version: String(adapter_version || '1.0.0'),
    capability: String(capability || ''),
    lane: String(lane || ''),
    env_refs: [...new Set((env_refs || []).map((x) => String(x)).filter(Boolean))].sort(compareCodePoints),
    input: input ?? {},
  }
  return sha256Hex(canonicalJson(payload))
}

export function assertValidAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new ExecutionError('adapter-unavailable', 'Adapter must be an object')
  }
  for (const method of ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') {
      throw new ExecutionError('adapter-unavailable', `Adapter missing required lifecycle method: ${method}()`)
    }
  }
  const desc = adapter.describe()
  if (!desc || typeof desc.id !== 'string' || !desc.id) {
    throw new ExecutionError('adapter-unavailable', 'Adapter describe() must return a non-empty id')
  }
  if (!desc.version || typeof desc.version !== 'string') {
    throw new ExecutionError('adapter-unavailable', `Adapter ${desc.id} describe() must return version`)
  }
  if (!Array.isArray(desc.lanes) || desc.lanes.some((l) => !LANES.includes(l))) {
    throw new ExecutionError('adapter-unavailable', `Adapter ${desc.id} declares invalid lanes`)
  }
  if (!Array.isArray(desc.capabilities)) {
    throw new ExecutionError('adapter-unavailable', `Adapter ${desc.id} describe() must return capabilities array`)
  }
  return desc
}

export function buildToolRequest(raw = {}) {
  const engagement_id = String(raw.engagement_id || '').trim()
  const adapter = String(raw.adapter || '').trim()
  const capability = String(raw.capability || '').trim()
  if (!engagement_id) throw new ExecutionError('invalid-input', 'ToolRequest.engagement_id is required')
  if (!adapter) throw new ExecutionError('invalid-input', 'ToolRequest.adapter is required')
  if (!capability) throw new ExecutionError('invalid-input', 'ToolRequest.capability is required')

  const execIn = raw.execution && typeof raw.execution === 'object' ? raw.execution : {}
  const lane = String(execIn.lane || (adapter === 'fixture' ? 'fixture' : 'vps-active')).trim()
  if (!LANES.includes(lane)) {
    throw new ExecutionError('invalid-input', `Invalid execution.lane: ${lane}`)
  }
  const timeout_ms = Number.isFinite(Number(execIn.timeout_ms)) && Number(execIn.timeout_ms) > 0
    ? Math.floor(Number(execIn.timeout_ms))
    : DEFAULT_TIMEOUT_MS
  const max_output_bytes = Number.isFinite(Number(execIn.max_output_bytes)) && Number(execIn.max_output_bytes) > 0
    ? Math.floor(Number(execIn.max_output_bytes))
    : DEFAULT_MAX_OUTPUT_BYTES
  const retry_limit = Number.isFinite(Number(execIn.retry_limit)) && Number(execIn.retry_limit) >= 0
    ? Math.floor(Number(execIn.retry_limit))
    : 1

  const input = raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input) ? raw.input : {}
  const adapter_version = raw.adapter_version ? String(raw.adapter_version) : '1.0.0'
  const run_id = raw.run_id ? String(raw.run_id) : crypto.randomUUID()
  const task_id = raw.task_id ? String(raw.task_id) : crypto.randomUUID()

  const ctxIn = raw.context && typeof raw.context === 'object' ? raw.context : {}
  const env_refs = Array.isArray(ctxIn.env_refs)
    ? ctxIn.env_refs.map((x) => String(x)).filter(Boolean)
    : []
  const scope_seeds = Array.isArray(ctxIn.scope_seeds) ? ctxIn.scope_seeds : null
  const idempotency_key = execIn.idempotency_key
    ? String(execIn.idempotency_key)
    : buildIdempotencyKey({ engagement_id, adapter, adapter_version, capability, lane, input, env_refs })

  const req = {
    task_id,
    run_id,
    engagement_id,
    adapter,
    adapter_version,
    capability,
    input,
    execution: {
      lane,
      timeout_ms,
      max_output_bytes,
      retry_limit,
      idempotency_key,
    },
    context: {
      root_session_id: ctxIn.root_session_id ? String(ctxIn.root_session_id) : null,
      workdir: ctxIn.workdir ? String(ctxIn.workdir) : null,
      env_refs,
      scope_seeds,
      artifact_dir: ctxIn.artifact_dir ? String(ctxIn.artifact_dir) : `runs/${run_id}`,
    },
  }
  if (raw.signal) {
    Object.defineProperty(req, 'signal', { enumerable: false, value: raw.signal })
  }
  return req
}

export function validateToolResult(result) {
  if (!result || typeof result !== 'object') {
    throw new ExecutionError('execution-failed', 'ToolResult must be an object')
  }
  if (!RESULT_STATUSES.includes(result.status)) {
    throw new ExecutionError('execution-failed', `Invalid ToolResult.status: ${result.status}`)
  }
  return {
    ok: Boolean(result.ok && result.status === 'succeeded'),
    status: result.status,
    run_id: String(result.run_id || ''),
    started_at: String(result.started_at || new Date().toISOString()),
    finished_at: String(result.finished_at || new Date().toISOString()),
    command: {
      display: redactText(result.command?.display ?? ''),
      exit_code: result.command?.exit_code ?? null,
    },
    stdout_ref: result.stdout_ref ?? null,
    stderr_ref: result.stderr_ref ?? null,
    observations: Array.isArray(result.observations) ? result.observations : [],
    artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
    metrics: {
      duration_ms: Number(result.metrics?.duration_ms ?? 0),
      stdout_bytes: Number(result.metrics?.stdout_bytes ?? 0),
      stderr_bytes: Number(result.metrics?.stderr_bytes ?? 0),
      parsed_items: Number(result.metrics?.parsed_items ?? (Array.isArray(result.observations) ? result.observations.length : 0)),
      preview_truncated: Boolean(result.metrics?.preview_truncated),
    },
    error: result.error ? normalizeError(result.error) : null,
    adapter_version: result.adapter_version ? String(result.adapter_version) : null,
    preview: result.preview ?? null,
  }
}

export function makeObservation({ kind, target = null, title = '', severity = 'info', confidence = 0.5, parser = 'generic@1.0.0', data = {} }) {
  return {
    id: crypto.randomUUID(),
    kind: String(kind || 'generic'),
    target: target ? String(target) : null,
    title: redactText(String(title || '')),
    severity: ['critical', 'high', 'medium', 'low', 'info'].includes(severity) ? severity : 'info',
    confidence: Math.max(0, Math.min(1, Number.isFinite(Number(confidence)) ? Number(confidence) : 0.5)),
    parser: String(parser),
    data: data && typeof data === 'object' ? data : {},
  }
}

export function buildErrorResult(request, err, extra = {}) {
  const normalized = normalizeError(err)
  const status = normalized.code === 'timeout'
    ? 'timeout'
    : normalized.code === 'cancelled'
      ? 'cancelled'
      : ['egress-violation', 'scope-violation', 'adapter-unavailable'].includes(normalized.code)
        ? 'blocked'
        : 'failed'
  const now = new Date().toISOString()
  return validateToolResult({
    ok: false,
    status,
    run_id: request?.run_id || '',
    started_at: extra.started_at || now,
    finished_at: extra.finished_at || now,
    command: extra.command || { display: '', exit_code: null },
    stdout_ref: extra.stdout_ref || null,
    stderr_ref: extra.stderr_ref || null,
    observations: extra.observations || [],
    artifacts: extra.artifacts || [],
    metrics: extra.metrics || { duration_ms: 0, stdout_bytes: 0, stderr_bytes: 0, parsed_items: 0 },
    error: normalized,
    adapter_version: request?.adapter_version || null,
    preview: extra.preview || null,
  })
}
