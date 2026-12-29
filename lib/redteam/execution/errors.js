/**
 * Structured execution error codes, recursive JSON/value redaction,
 * sensitive CLI flag redaction, and minimal subprocess env builder.
 */
export const ERROR_CODES = Object.freeze([
  'timeout',
  'cancelled',
  'adapter-unavailable',
  'invalid-input',
  'parse-failed',
  'execution-failed',
  'egress-violation',
  'scope-violation',
])

export class ExecutionError extends Error {
  constructor(code, message, meta = {}) {
    const normalized = ERROR_CODES.includes(code) ? code : 'execution-failed'
    super(String(message || normalized))
    this.name = 'ExecutionError'
    this.code = normalized
    this.retryable = Boolean(meta.retryable)
    this.details = meta.details && typeof meta.details === 'object' ? meta.details : null
    if (meta.cause !== undefined) this.cause = meta.cause
  }

  toJSON() {
    return {
      code: this.code,
      message: redactText(this.message),
      retryable: this.retryable,
      details: this.details ? redactValue(this.details) : null,
    }
  }
}

export function normalizeError(err, fallbackCode = 'execution-failed') {
  if (!err) return null
  if (err instanceof ExecutionError) return err.toJSON()
  if (typeof err === 'object' && ERROR_CODES.includes(err.code)) {
    return {
      code: err.code,
      message: redactText(String(err.message || err.code)),
      retryable: Boolean(err.retryable),
      details: err.details && typeof err.details === 'object' ? redactValue(err.details) : null,
    }
  }
  const msg = redactText(err && err.message ? String(err.message) : String(err))
  return {
    code: ERROR_CODES.includes(fallbackCode) ? fallbackCode : 'execution-failed',
    message: msg,
    retryable: fallbackCode === 'timeout',
    details: null,
  }
}

const SENSITIVE_KEY_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|secret|client[_-]?secret|password|passwd|pwd|private[_-]?key|ssh[_-]?key|fofa[_-]?key)$/i

const SECRET_STRING_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  /(Basic\s+)[A-Za-z0-9+/=]{8,}/gi,
  /((?:authorization|cookie|api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|pwd)["']?\s*[:=]\s*["']?)[^\s"',;}]{3,}/gi,
  /(sk-[A-Za-z0-9_-]{8,})/g,
]

export function redactText(text) {
  let out = String(text ?? '')
  // If string looks like JSON, parse -> redact keys -> stringify
  const trimmed = out.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed)
      return JSON.stringify(redactValue(parsed))
    } catch { /* fall through to regex redaction */ }
  }
  for (const re of SECRET_STRING_PATTERNS) {
    out = out.replace(re, (_m, prefix) => {
      if (prefix && !/^sk-/i.test(prefix)) return `${prefix}[REDACTED]`
      return '[REDACTED]'
    })
  }
  return out
}

export function redactValue(value, depth = 0) {
  if (depth > 16) return '[MAX_DEPTH]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactText(value)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = redactValue(v, depth + 1)
    }
  }
  return out
}

const SENSITIVE_FLAGS = new Set(['-H', '--header', '--token', '--password', '--pass', '--cookie', '-b', '--auth', '--api-key'])

export function redactCommandDisplay(cmd, args = [], envRefKeys = []) {
  const arr = (args || []).map((a) => String(a))
  const safeArgs = []
  let redactNext = false
  for (const a of arr) {
    if (redactNext) {
      safeArgs.push('[REDACTED]')
      redactNext = false
      continue
    }
    if (SENSITIVE_FLAGS.has(a)) {
      safeArgs.push(a)
      redactNext = true
      continue
    }
    const eqAt = a.indexOf('=')
    if (eqAt > 0 && SENSITIVE_FLAGS.has(a.slice(0, eqAt))) {
      safeArgs.push(`${a.slice(0, eqAt)}=[REDACTED]`)
      continue
    }
    safeArgs.push(redactText(a))
  }
  const parts = [String(cmd || '')].concat(safeArgs)
  let line = parts.map((p) => (/\s/.test(p) ? JSON.stringify(p) : p)).join(' ')
  if (Array.isArray(envRefKeys) && envRefKeys.length > 0) {
    line += ` [env_refs:${envRefKeys.join(',')}]`
  }
  return line
}

const BASE_ENV_ALLOWLIST = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'SYSTEMDRIVE',
  'ComSpec', 'COMSPEC', 'WINDIR', 'ProgramData', 'ALLUSERSPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
]

/**
 * Minimal subprocess environment: ONLY OS essentials + explicitly declared env_refs.
 * Prevents unrelated host API keys/tokens from leaking to arbitrary child processes.
 */
export function buildMinimalEnv(envRefs = [], sourceEnv = process.env) {
  const out = {}
  for (const key of BASE_ENV_ALLOWLIST) {
    if (sourceEnv && sourceEnv[key] !== undefined) out[key] = sourceEnv[key]
  }
  for (const ref of Array.isArray(envRefs) ? envRefs : []) {
    const name = String(ref || '').trim()
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
    if (sourceEnv && sourceEnv[name] !== undefined) out[name] = sourceEnv[name]
  }
  return out
}
