/**
 * Generic fallback output parser (versioned).
 * Never throws on malformed/binary/empty output; extracts basic redacted line summary.
 */
import { makeObservation } from '../../execution/contract.js'

export const PARSER_ID = 'generic@1.0.0'

export function parseGeneric(rawStdout, meta = {}) {
  const buf = Buffer.isBuffer(rawStdout) ? rawStdout : Buffer.from(String(rawStdout ?? ''), 'utf8')
  if (buf.length === 0) {
    return { ok: true, parser: PARSER_ID, observations: [], warnings: ['empty-output'] }
  }
  const hasReplacement = buf.toString('utf8').includes('\uFFFD')
  const text = buf.toString('utf8')
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const preview = lines.slice(0, 20)
  return {
    ok: true,
    parser: PARSER_ID,
    observations: preview.length > 0 ? [
      makeObservation({
        kind: 'raw-summary',
        target: meta.target || null,
        title: `Generic output (${lines.length} non-empty lines, ${buf.length} bytes)`,
        severity: 'info',
        confidence: hasReplacement ? 0.2 : 0.5,
        parser: PARSER_ID,
        data: { line_count: lines.length, preview_lines: preview, invalid_utf8: hasReplacement },
      }),
    ] : [],
    warnings: hasReplacement ? ['invalid-utf8-replaced'] : [],
  }
}
