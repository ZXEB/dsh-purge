/**
 * Versioned Nuclei JSONL parser (targets Nuclei v3 schema).
 * Mixed valid+invalid lines now return `ok: false` with structured `parse_error`
 * while preserving parsed candidate observations for review.
 */
import { makeObservation } from '../../execution/contract.js'
import { ExecutionError } from '../../execution/errors.js'

export const PARSER_ID = 'nuclei@3.x'

export function parseNucleiJsonl(rawStdout, options = {}) {
  const buf = Buffer.isBuffer(rawStdout) ? rawStdout : Buffer.from(String(rawStdout ?? ''), 'utf8')
  if (buf.length === 0) {
    return { ok: true, parser: PARSER_ID, observations: [], warnings: ['empty-output'], errors: [], parse_error: null }
  }
  const text = buf.toString('utf8')
  if (text.includes('\uFFFD') && options.strict !== false) {
    throw new ExecutionError('parse-failed', 'Nuclei output contains invalid UTF-8 bytes', {
      details: { parser: PARSER_ID },
    })
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const observations = []
  const errors = []

  for (let i = 0; i < lines.length; i++) {
    let row
    try {
      row = JSON.parse(lines[i])
    } catch (err) {
      errors.push({ line: i + 1, error: err.message })
      continue
    }
    if (!row || typeof row !== 'object' || typeof row['template-id'] !== 'string' || !row.info || typeof row.info !== 'object') {
      errors.push({ line: i + 1, error: 'missing required Nuclei v3 fields (template-id, info)' })
      continue
    }
    const target = row['matched-at'] || row.host || row.url || null
    const sev = String(row.info.severity || 'info').toLowerCase()
    observations.push(makeObservation({
      kind: 'vuln-finding',
      target,
      title: `${row.info.name || row['template-id']} (${row['template-id']})`,
      severity: sev,
      confidence: row['matcher-status'] === false ? 0.2 : 0.85,
      parser: PARSER_ID,
      data: {
        template_id: row['template-id'],
        matcher_name: row['matcher-name'] || null,
        type: row.type || null,
        host: row.host || null,
        matched_at: row['matched-at'] || null,
        cve: row.info?.classification?.['cve-id'] || [],
        tags: row.info?.tags || [],
      },
    }))
  }

  if (errors.length > 0 && observations.length === 0) {
    throw new ExecutionError('parse-failed', `Failed to parse Nuclei v3 JSONL (${errors.length} bad lines)`, {
      details: { parser: PARSER_ID, sample_errors: errors.slice(0, 5) },
    })
  }

  if (errors.length > 0) {
    return {
      ok: false,
      parser: PARSER_ID,
      observations,
      warnings: [`partial-parse-errors:${errors.length}`],
      errors,
      parse_error: new ExecutionError('parse-failed', `Partial parse failure: ${errors.length} invalid Nuclei v3 lines`, {
        details: { parser: PARSER_ID, valid_items: observations.length, bad_lines: errors.length, sample_errors: errors.slice(0, 5) },
      }).toJSON(),
    }
  }

  return { ok: true, parser: PARSER_ID, observations, warnings: [], errors: [], parse_error: null }
}
