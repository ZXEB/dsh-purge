/**
 * Parser registry & normalization entrypoint.
 * Unknown parsers return structured `parse-failed` unless fallbackToGeneric=true.
 * Partial parse errors preserve `parse_error` so adapters never silently report success.
 */
import { parseGeneric } from './parsers/generic.js'
import { parseNucleiJsonl } from './parsers/nuclei.js'
import { ExecutionError, normalizeError } from '../execution/errors.js'

const PARSERS = new Map([
  ['generic', parseGeneric],
  ['generic@1.0.0', parseGeneric],
  ['nuclei', parseNucleiJsonl],
  ['nuclei@3.x', parseNucleiJsonl],
])

export function registerParser(name, fn) {
  PARSERS.set(String(name), fn)
}

export function listParsers() {
  return [...PARSERS.keys()]
}

export function normalizeOutput(parserName, rawStdout, options = {}) {
  const key = String(parserName || 'generic').trim()
  const fn = PARSERS.get(key)
  if (!fn) {
    const parseErr = normalizeError(
      new ExecutionError('parse-failed', `Unknown parser: ${key}`, { details: { parser: key } }),
      'parse-failed',
    )
    if (options.fallbackToGeneric) {
      const fb = parseGeneric(rawStdout, options)
      return {
        ...fb,
        ok: false,
        warnings: [...(fb.warnings || []), `unknown-parser:${key}`, 'fallback-to-generic'],
        parse_error: parseErr,
      }
    }
    return {
      ok: false,
      parser: key,
      observations: [],
      warnings: [`unknown-parser:${key}`],
      parse_error: parseErr,
    }
  }
  try {
    const res = fn(rawStdout, options)
    if (!res.ok) {
      const errDetail = res.parse_error || normalizeError(
        new ExecutionError('parse-failed', `Parser "${key}" reported incomplete/invalid output`, {
          details: { parser: key, warnings: res.warnings || [], errors: res.errors || [] },
        }),
        'parse-failed',
      )
      return { ...res, ok: false, parse_error: errDetail }
    }
    return { ...res, parse_error: null }
  } catch (err) {
    const parseErr = normalizeError(err, 'parse-failed')
    if (options.fallbackToGeneric) {
      const fb = parseGeneric(rawStdout, options)
      return {
        ...fb,
        ok: false,
        warnings: [...(fb.warnings || []), 'fallback-to-generic'],
        parse_error: parseErr,
      }
    }
    return {
      ok: false,
      parser: key,
      observations: [],
      warnings: ['parse-failed'],
      parse_error: parseErr,
    }
  }
}
