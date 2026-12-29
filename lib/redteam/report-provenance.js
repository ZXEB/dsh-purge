/**
 * Additive report provenance projector.
 * Gracefully degrades if `runtime.db` is empty, corrupted, or missing tables so
 * legacy report export NEVER breaks. Escapes Markdown table cells properly.
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function escapeMdCell(value) {
  return String(value ?? '-')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
}

export function readRuntimeProvenance(engagementDir) {
  const dbPath = path.join(String(engagementDir || ''), 'runtime.db')
  if (!fs.existsSync(dbPath)) return null

  let db
  try {
    const size = fs.statSync(dbPath).size
    if (size === 0) {
      return { db_path: dbPath, degraded: true, error: 'runtime.db is empty (0 bytes)', campaigns: [], runs: [], events_count: 0 }
    }
    db = new DatabaseSync(dbPath, { readOnly: true })
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
    )
    const required = ['campaign', 'task', 'run', 'artifact', 'event']
    const missing = required.filter((t) => !tables.has(t))
    if (missing.length > 0) {
      return {
        db_path: dbPath,
        degraded: true,
        error: `runtime.db missing required tables: ${missing.join(', ')}`,
        campaigns: [],
        runs: [],
        events_count: 0,
      }
    }

    const campaigns = db.prepare(
      'SELECT id, name, mode, status, created_at, started_at, finished_at FROM campaign ORDER BY created_at DESC',
    ).all()
    const runs = db.prepare(
      `SELECT r.id, r.campaign_id, r.task_id, t.task_key, t.role, r.adapter, r.adapter_version,
              r.lane, r.status, r.attempt, r.reused_from_run_id, r.command_display, r.exit_code,
              r.stdout_ref, r.stderr_ref, r.started_at, r.finished_at
       FROM run r
       LEFT JOIN task t ON t.id = r.task_id
       ORDER BY r.started_at ASC`,
    ).all()
    const artifactsByRun = new Map()
    for (const a of db.prepare('SELECT run_id, label, rel_path, sha256, size, mime FROM artifact ORDER BY label').all()) {
      if (!artifactsByRun.has(a.run_id)) artifactsByRun.set(a.run_id, [])
      artifactsByRun.get(a.run_id).push(a)
    }
    const eventsCount = db.prepare('SELECT COUNT(*) AS c FROM event').get()?.c ?? 0
    return {
      db_path: dbPath,
      degraded: false,
      error: null,
      campaigns,
      runs: runs.map((r) => ({ ...r, artifacts: artifactsByRun.get(r.id) || [] })),
      events_count: eventsCount,
    }
  } catch (err) {
    return {
      db_path: dbPath,
      degraded: true,
      error: err && err.message ? err.message : String(err),
      campaigns: [],
      runs: [],
      events_count: 0,
    }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

export function renderProvenanceMarkdown(provenance) {
  if (!provenance) return ''
  if (provenance.degraded) {
    return [
      '',
      '---',
      '',
      '## 附录：Runtime v2 运行溯源（降级提示）',
      '',
      `> 注意：检测到异常 \`runtime.db\`，已跳过溯源表投影而不影响主报告导出。原因：${escapeMdCell(provenance.error)}`,
      '',
    ].join('\n')
  }
  if (provenance.campaigns.length === 0 && provenance.runs.length === 0) return ''

  const lines = [
    '',
    '---',
    '',
    '## 附录：Runtime v2 运行溯源（增量）',
    '',
    `- Campaign 数：${provenance.campaigns.length}`,
    `- Run 记录数：${provenance.runs.length}`,
    `- 审计事件数：${provenance.events_count}`,
    '',
    '| Run ID | Task | Role | Adapter | Lane | Status | Exit | Stdout SHA-256 (12) | Reused From |',
    '|---|---|---|---|---|---|---:|---|---|',
  ]
  for (const r of provenance.runs) {
    const stdoutSha = (r.stdout_ref || '').replace(/^artifacts\//, '').slice(0, 12) || '-'
    const reused = r.reused_from_run_id ? escapeMdCell(r.reused_from_run_id.slice(0, 8)) : '-'
    const taskLabel = escapeMdCell(r.task_key || r.task_id)
    lines.push(
      `| \`${escapeMdCell(String(r.id || '').slice(0, 8))}\` | \`${taskLabel}\` | ${escapeMdCell(r.role)} | \`${escapeMdCell(`${r.adapter}@${r.adapter_version}`)}\` | \`${escapeMdCell(r.lane)}\` | ${escapeMdCell(r.status)} | ${escapeMdCell(r.exit_code)} | \`${escapeMdCell(stdoutSha)}\` | ${reused} |`,
    )
  }
  lines.push('')
  return lines.join('\n')
}
