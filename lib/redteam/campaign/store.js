/**
 * Per-engagement SQLite Runtime Store (`<engagementDir>/runtime.db`) +
 * Global Host Runtime Store (`<redteamRoot>/runtime-global.db`).
 * - Atomic `idempotency_claim` prevents concurrent duplicate execution
 * - Conditional completion refuses to overwrite `cancelled` tasks (records late result)
 * - Unified lease expiration transitions `leased` -> `ready` / `running` -> `needs-reconcile`
 * - Enforces `success_criteria` & `evidence_requirements` before accepting `succeeded`
 * - Writes durable `outbox` items atomically in the same transaction
 * - Read-only helper `openRuntimeStoreIfExists` never creates directories or phantom engagements
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EVENTS } from './events.js'
import { migrateGlobalRuntimeDb, migrateRuntimeDb } from './migrations.js'
import { evaluateDependencies } from './planner.js'
import { DEFAULT_MAX_OUTPUT_BYTES } from '../execution/contract.js'
import { ExecutionError } from '../execution/errors.js'

const nowIso = () => new Date().toISOString()

function parseJson(s, fallback) {
  if (typeof s !== 'string' || !s) return fallback
  try { return JSON.parse(s) } catch { return fallback }
}

function hydrateTask(row) {
  if (!row) return null
  return {
    ...row,
    input: parseJson(row.input_json, {}),
    success_criteria: parseJson(row.success_criteria_json, {}),
    evidence_requirements: parseJson(row.evidence_requirements_json, []),
    last_error: parseJson(row.last_error_json, null),
    result_summary: parseJson(row.result_summary_json, null),
  }
}

function hydrateRun(row) {
  if (!row) return null
  return {
    ...row,
    observations: parseJson(row.observations_json, []),
    metrics: parseJson(row.metrics_json, {}),
    error: parseJson(row.error_json, null),
  }
}

function evaluateCompletionGates(taskRow, result, artifacts) {
  const criteria = parseJson(taskRow?.success_criteria_json, {})
  const reqEvidence = parseJson(taskRow?.evidence_requirements_json, [])
  const obsCount = Array.isArray(result.observations) ? result.observations.length : 0

  if (Number.isFinite(Number(criteria.min_observations)) && obsCount < Number(criteria.min_observations)) {
    return { ok: false, reason: `success_criteria.min_observations=${criteria.min_observations} not met (got ${obsCount})` }
  }
  if (Array.isArray(reqEvidence) && reqEvidence.length > 0 && Array.isArray(artifacts) && artifacts.length > 0) {
    const have = new Set(artifacts.flatMap((a) => [a.label, a.run_rel_path, path.basename(String(a.path || ''))]))
    const missing = reqEvidence.filter((req) => !have.has(req))
    if (missing.length > 0) {
      return { ok: false, reason: `missing required evidence: ${missing.join(', ')}` }
    }
  }
  return { ok: true, reason: null }
}

export class RuntimeStore {
  constructor(engagementId, engagementDir, { readOnly = false } = {}) {
    this.engagementId = String(engagementId)
    this.engagementDir = path.resolve(engagementDir)
    this.readOnly = Boolean(readOnly)
    this.dbPath = path.join(this.engagementDir, 'runtime.db')
    if (this.readOnly) {
      if (!fs.existsSync(this.dbPath)) {
        throw new Error(`runtime.db does not exist for ${engagementId}`)
      }
      this.db = new DatabaseSync(this.dbPath, { readOnly: true })
    } else {
      fs.mkdirSync(this.engagementDir, { recursive: true })
      this.db = new DatabaseSync(this.dbPath)
      migrateRuntimeDb(this.db)
    }
    this.closed = false
  }

  close() {
    if (this.closed) return
    this.closed = true
    try { this.db.close() } catch { /* ignore */ }
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  appendEvent({ campaign_id = null, task_id = null, run_id = null, type, payload = {} }, at = nowIso()) {
    this.db.prepare(
      `INSERT INTO event (campaign_id, task_id, run_id, type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(campaign_id, task_id, run_id, String(type), JSON.stringify(payload ?? {}), at)
  }

  createCampaign(compiledPlan) {
    if (compiledPlan.engagement_id !== this.engagementId) {
      throw new ExecutionError('invalid-input', `Plan engagement "${compiledPlan.engagement_id}" does not match store "${this.engagementId}"`)
    }
    const ts = nowIso()
    const campaignId = crypto.randomUUID()
    return this.tx(() => {
      this.db.prepare(
        `INSERT INTO campaign (id, engagement_id, name, mode, status, plan_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`,
      ).run(
        campaignId,
        this.engagementId,
        compiledPlan.name,
        compiledPlan.mode,
        JSON.stringify({ topo_order: compiledPlan.topo_order, scope_seeds: compiledPlan.scope_seeds || null }),
        ts,
        ts,
      )

      const keyToId = new Map()
      for (const t of compiledPlan.tasks) {
        keyToId.set(t.task_key, t.id)
        const initialStatus = t.depends_on.length === 0 ? 'ready' : 'draft'
        this.db.prepare(
          `INSERT INTO task (
            id, campaign_id, task_key, role, capability, adapter, lane, join_policy,
            status, input_json, success_criteria_json, evidence_requirements_json,
            timeout_ms, max_output_bytes, retry_limit, attempts, idempotency_key,
            next_on_success, next_on_failure, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        ).run(
          t.id, campaignId, t.task_key, t.role, t.capability, t.adapter, t.lane, t.join_policy,
          initialStatus, JSON.stringify(t.input), JSON.stringify(t.success_criteria), JSON.stringify(t.evidence_requirements),
          t.timeout_ms, t.max_output_bytes || DEFAULT_MAX_OUTPUT_BYTES, t.retry_limit, t.idempotency_key,
          t.next_on_success, t.next_on_failure, ts, ts,
        )
        this.appendEvent({ campaign_id: campaignId, task_id: t.id, type: EVENTS.TASK_CREATED, payload: { task_key: t.task_key, status: initialStatus } }, ts)
        if (initialStatus === 'ready') {
          this.appendEvent({ campaign_id: campaignId, task_id: t.id, type: EVENTS.TASK_READY, payload: { task_key: t.task_key } }, ts)
        }
      }

      for (const t of compiledPlan.tasks) {
        for (const depKey of t.depends_on) {
          this.db.prepare(
            `INSERT INTO task_dependency (campaign_id, task_id, depends_on_task_id, condition)
             VALUES (?, ?, ?, 'succeeded')`,
          ).run(campaignId, t.id, keyToId.get(depKey))
        }
      }

      this.appendEvent({
        campaign_id: campaignId,
        type: EVENTS.CAMPAIGN_CREATED,
        payload: { name: compiledPlan.name, mode: compiledPlan.mode, task_count: compiledPlan.tasks.length, topo_order: compiledPlan.topo_order },
      }, ts)

      return this.getCampaign(campaignId)
    })
  }

  appendTasks(campaignId, tasks = []) {
    const camp = this.db.prepare('SELECT * FROM campaign WHERE id = ? AND engagement_id = ?').get(campaignId, this.engagementId)
    if (!camp) throw new ExecutionError('invalid-input', `Campaign not found: ${campaignId}`)
    const ts = nowIso()
    return this.tx(() => {
      const existing = new Map(
        this.db.prepare('SELECT id, task_key FROM task WHERE campaign_id = ?').all(campaignId).map((r) => [r.task_key, r.id]),
      )
      const added = []
      for (const raw of tasks) {
        if (existing.has(raw.task_key)) continue
        const id = raw.id || crypto.randomUUID()
        const deps = (raw.depends_on || []).filter((k) => existing.has(k))
        const status = deps.length === 0 ? 'ready' : 'draft'
        this.db.prepare(
          `INSERT INTO task (
            id, campaign_id, task_key, role, capability, adapter, lane, join_policy,
            status, input_json, success_criteria_json, evidence_requirements_json,
            timeout_ms, max_output_bytes, retry_limit, attempts, idempotency_key, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        ).run(
          id, campaignId, raw.task_key, raw.role || 'recon', raw.capability, raw.adapter || null,
          raw.lane || 'fixture', raw.join_policy || 'all', status,
          JSON.stringify(raw.input || {}), JSON.stringify(raw.success_criteria || {}), JSON.stringify(raw.evidence_requirements || []),
          raw.timeout_ms || 60_000, raw.max_output_bytes || DEFAULT_MAX_OUTPUT_BYTES, raw.retry_limit ?? 1,
          raw.idempotency_key || null, ts, ts,
        )
        for (const depKey of deps) {
          this.db.prepare(
            'INSERT OR IGNORE INTO task_dependency (campaign_id, task_id, depends_on_task_id, condition) VALUES (?, ?, ?, ?)',
          ).run(campaignId, id, existing.get(depKey), 'succeeded')
        }
        existing.set(raw.task_key, id)
        this.appendEvent({ campaign_id: campaignId, task_id: id, type: EVENTS.INTEL_LOOP_TRIGGERED, payload: { task_key: raw.task_key, reason: raw.reason || null } }, ts)
        added.push(raw.task_key)
      }
      if (added.length > 0 && camp.status === 'succeeded') {
        this.db.prepare("UPDATE campaign SET status = 'running', finished_at = NULL, updated_at = ? WHERE id = ?").run(ts, campaignId)
      }
      this.refreshReadyAndBlocked(campaignId, ts)
      return added
    })
  }

  getCampaign(campaignId) {
    const camp = this.db.prepare('SELECT * FROM campaign WHERE id = ? AND engagement_id = ?').get(campaignId, this.engagementId)
    if (!camp) return null
    const tasks = this.db.prepare('SELECT * FROM task WHERE campaign_id = ? ORDER BY created_at, task_key').all(campaignId).map(hydrateTask)
    const deps = this.db.prepare('SELECT task_id, depends_on_task_id, condition FROM task_dependency WHERE campaign_id = ?').all(campaignId)
    const activeLeases = this.db.prepare("SELECT * FROM lease WHERE campaign_id = ? AND status = 'active'").all(campaignId)
    const counts = {}
    for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1
    return {
      ...camp,
      plan: parseJson(camp.plan_json, {}),
      task_counts: counts,
      tasks,
      dependencies: deps,
      active_leases: activeLeases,
    }
  }

  listCampaigns() {
    return this.db.prepare('SELECT * FROM campaign WHERE engagement_id = ? ORDER BY created_at DESC').all(this.engagementId).map((c) => {
      const counts = {}
      for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM task WHERE campaign_id = ? GROUP BY status').all(c.id)) {
        counts[r.status] = r.n
      }
      return { ...c, plan: parseJson(c.plan_json, {}), task_counts: counts }
    })
  }

  getTask(taskId) {
    return hydrateTask(this.db.prepare('SELECT * FROM task WHERE id = ?').get(taskId))
  }

  getRun(runId) {
    const row = this.db.prepare('SELECT * FROM run WHERE id = ? AND engagement_id = ?').get(runId, this.engagementId)
    if (!row) return null
    const artifacts = this.db.prepare('SELECT * FROM artifact WHERE run_id = ? ORDER BY label').all(runId)
    return { ...hydrateRun(row), artifacts }
  }

  listRuns(campaignId = null, limit = 100) {
    const sql = campaignId
      ? 'SELECT * FROM run WHERE engagement_id = ? AND campaign_id = ? ORDER BY started_at DESC LIMIT ?'
      : 'SELECT * FROM run WHERE engagement_id = ? ORDER BY started_at DESC LIMIT ?'
    const args = campaignId ? [this.engagementId, campaignId, limit] : [this.engagementId, limit]
    return this.db.prepare(sql).all(...args).map((r) => ({
      ...hydrateRun(r),
      artifacts: this.db.prepare('SELECT * FROM artifact WHERE run_id = ? ORDER BY label').all(r.id),
    }))
  }

  listEvents(campaignId = null, limit = 200) {
    const rows = campaignId
      ? this.db.prepare('SELECT * FROM event WHERE campaign_id = ? ORDER BY id ASC LIMIT ?').all(campaignId, limit)
      : this.db.prepare('SELECT * FROM event ORDER BY id ASC LIMIT ?').all(limit)
    return rows.map((e) => ({ ...e, payload: parseJson(e.payload_json, {}) }))
  }

  listPendingOutbox(limit = 50) {
    return this.db.prepare("SELECT * FROM outbox WHERE status = 'pending' ORDER BY id ASC LIMIT ?").all(limit)
      .map((r) => ({ ...r, payload: parseJson(r.payload_json, {}) }))
  }

  markOutbox(id, status, errorMsg = null) {
    const ts = nowIso()
    this.db.prepare(
      'UPDATE outbox SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?',
    ).run(status, errorMsg, ts, id)
  }

  setCampaignStatus(campaignId, status, eventType, payload = {}) {
    const ts = nowIso()
    return this.tx(() => {
      const camp = this.db.prepare('SELECT * FROM campaign WHERE id = ? AND engagement_id = ?').get(campaignId, this.engagementId)
      if (!camp) throw new ExecutionError('invalid-input', `Campaign not found: ${campaignId}`)
      const startedAt = status === 'running' && !camp.started_at ? ts : camp.started_at
      const finishedAt = ['succeeded', 'failed', 'cancelled', 'simulated'].includes(status) ? ts : null
      this.db.prepare(
        'UPDATE campaign SET status = ?, updated_at = ?, started_at = ?, finished_at = ? WHERE id = ?',
      ).run(status, ts, startedAt, finishedAt, campaignId)
      this.appendEvent({ campaign_id: campaignId, type: eventType, payload }, ts)
      return this.getCampaign(campaignId)
    })
  }

  findSucceededRunByIdempotencyKey(idempotencyKey) {
    if (!idempotencyKey) return null
    const row = this.db.prepare(
      "SELECT * FROM run WHERE engagement_id = ? AND idempotency_key = ? AND status = 'succeeded' ORDER BY finished_at DESC LIMIT 1",
    ).get(this.engagementId, idempotencyKey)
    if (!row) return null
    return {
      ...hydrateRun(row),
      artifacts: this.db.prepare('SELECT * FROM artifact WHERE run_id = ? ORDER BY label').all(row.id),
    }
  }

  /**
   * Atomic idempotency claim:
   * - If no claim exists -> insert 'claimed' and return { action: 'execute' }
   * - If claim is 'succeeded' -> return { action: 'reuse', run }
   * - If claim is 'claimed' or 'needs-reconcile' -> return { action: 'skip-inflight', claim }
   * - If claim is 'failed' -> re-claim for retry and return { action: 'execute' }
   */
  claimIdempotency({ idempotencyKey, taskId, runId }) {
    const ts = nowIso()
    return this.tx(() => {
      const existing = this.db.prepare(
        'SELECT * FROM idempotency_claim WHERE engagement_id = ? AND idempotency_key = ?',
      ).get(this.engagementId, idempotencyKey)
      if (!existing) {
        this.db.prepare(
          `INSERT INTO idempotency_claim (engagement_id, idempotency_key, status, run_id, task_id, created_at, updated_at)
           VALUES (?, ?, 'claimed', ?, ?, ?, ?)`,
        ).run(this.engagementId, idempotencyKey, runId, taskId, ts, ts)
        return { action: 'execute' }
      }
      if (existing.status === 'succeeded') {
        const prior = existing.run_id
          ? this.getRun(existing.run_id)
          : this.findSucceededRunByIdempotencyKey(idempotencyKey)
        if (prior && prior.status === 'succeeded') return { action: 'reuse', run: prior }
      }
      if (existing.status === 'claimed' || existing.status === 'needs-reconcile') {
        return { action: 'wait', claim: existing }
      }
      // Failed / cancelled claim may be re-claimed cleanly
      this.db.prepare(
        "UPDATE idempotency_claim SET status = 'claimed', run_id = ?, task_id = ?, updated_at = ? WHERE engagement_id = ? AND idempotency_key = ?",
      ).run(runId, taskId, ts, this.engagementId, idempotencyKey)
      return { action: 'execute' }
    })
  }

  _expireLeasesLocked(nowStr) {
    const expired = this.db.prepare(
      "SELECT * FROM lease WHERE status = 'active' AND expires_at <= ?",
    ).all(nowStr)
    const report = { expired_leases: [], requeued_tasks: [], needs_reconcile_tasks: [] }
    for (const l of expired) {
      this.db.prepare("UPDATE lease SET status = 'expired', released_at = ? WHERE id = ?").run(nowStr, l.id)
      this.appendEvent({ campaign_id: l.campaign_id, task_id: l.task_id, run_id: l.run_id, type: EVENTS.LEASE_EXPIRED, payload: { lease_id: l.id } }, nowStr)
      report.expired_leases.push(l.id)

      const task = this.db.prepare('SELECT * FROM task WHERE id = ?').get(l.task_id)
      if (!task || ['succeeded', 'failed', 'cancelled', 'skipped'].includes(task.status)) continue
      const run = l.run_id ? this.db.prepare('SELECT * FROM run WHERE id = ?').get(l.run_id) : null
      if (run && run.status === 'running') {
        this.db.prepare("UPDATE run SET status = 'needs-reconcile', error_json = ?, finished_at = ? WHERE id = ?").run(
          JSON.stringify({ code: 'execution-failed', message: 'Lease expired while run was in flight', retryable: false }),
          nowStr,
          run.id,
        )
        this.db.prepare("UPDATE task SET status = 'needs-reconcile', updated_at = ? WHERE id = ?").run(nowStr, task.id)
        this.db.prepare("UPDATE idempotency_claim SET status = 'needs-reconcile', updated_at = ? WHERE engagement_id = ? AND idempotency_key = ?")
          .run(nowStr, this.engagementId, run.idempotency_key)
        this.appendEvent({ campaign_id: task.campaign_id, task_id: task.id, run_id: run.id, type: EVENTS.TASK_NEEDS_RECONCILE, payload: { reason: 'lease-expired-inflight' } }, nowStr)
        report.needs_reconcile_tasks.push(task.id)
      } else if (task.status === 'leased') {
        // Safe to re-queue lease-only task (never invoked adapter)
        this.db.prepare("UPDATE task SET status = 'ready', updated_at = ? WHERE id = ?").run(nowStr, task.id)
        this.appendEvent({ campaign_id: task.campaign_id, task_id: task.id, type: EVENTS.TASK_STALE, payload: { lease_id: l.id, action: 'requeued' } }, nowStr)
        this.appendEvent({ campaign_id: task.campaign_id, task_id: task.id, type: EVENTS.TASK_READY, payload: { requeued_from_expired_lease: true } }, nowStr)
        report.requeued_tasks.push(task.id)
      }
    }
    return report
  }

  acquireLease({ campaignId, taskId, owner = 'scheduler', limit = 3, ttlMs = 30_000, now = new Date() }) {
    const nowStr = now.toISOString()
    const expiresStr = new Date(now.getTime() + ttlMs).toISOString()
    return this.tx(() => {
      this._expireLeasesLocked(nowStr)
      const activeCount = this.db.prepare(
        "SELECT COUNT(*) AS c FROM lease WHERE status = 'active' AND expires_at > ?",
      ).get(nowStr).c
      if (activeCount >= limit) {
        return { acquired: false, reason: 'quota-exceeded', active: activeCount, limit }
      }
      const task = this.db.prepare('SELECT * FROM task WHERE id = ? AND campaign_id = ?').get(taskId, campaignId)
      if (!task) return { acquired: false, reason: 'task-not-found', active: activeCount, limit }
      if (task.status !== 'ready') {
        return { acquired: false, reason: `task-not-ready:${task.status}`, active: activeCount, limit }
      }

      const leaseId = crypto.randomUUID()
      this.db.prepare(
        `INSERT INTO lease (id, campaign_id, task_id, owner, status, ttl_ms, acquired_at, heartbeat_at, expires_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      ).run(leaseId, campaignId, taskId, owner, ttlMs, nowStr, nowStr, expiresStr)
      this.db.prepare("UPDATE task SET status = 'leased', updated_at = ? WHERE id = ?").run(nowStr, taskId)
      this.appendEvent({ campaign_id: campaignId, task_id: taskId, type: EVENTS.LEASE_ACQUIRED, payload: { lease_id: leaseId, owner, ttl_ms: ttlMs } }, nowStr)
      this.appendEvent({ campaign_id: campaignId, task_id: taskId, type: EVENTS.TASK_LEASED, payload: { lease_id: leaseId } }, nowStr)
      return { acquired: true, lease_id: leaseId, active: activeCount + 1, limit, expires_at: expiresStr }
    })
  }

  heartbeatLease(leaseId, ttlMs = null, now = new Date()) {
    const nowStr = now.toISOString()
    return this.tx(() => {
      const l = this.db.prepare("SELECT * FROM lease WHERE id = ? AND status = 'active'").get(leaseId)
      if (!l) return { ok: false, reason: 'lease-not-active' }
      const effectiveTtl = ttlMs ?? l.ttl_ms
      const expiresStr = new Date(now.getTime() + effectiveTtl).toISOString()
      this.db.prepare('UPDATE lease SET heartbeat_at = ?, expires_at = ? WHERE id = ?').run(nowStr, expiresStr, leaseId)
      this.appendEvent({ campaign_id: l.campaign_id, task_id: l.task_id, run_id: l.run_id, type: EVENTS.LEASE_HEARTBEAT, payload: { lease_id: leaseId, expires_at: expiresStr } }, nowStr)
      return { ok: true, lease_id: leaseId, expires_at: expiresStr }
    })
  }

  releaseLease(leaseId, now = new Date()) {
    const nowStr = now.toISOString()
    return this.tx(() => {
      const l = this.db.prepare("SELECT * FROM lease WHERE id = ? AND status = 'active'").get(leaseId)
      if (!l) return { ok: false }
      this.db.prepare("UPDATE lease SET status = 'released', released_at = ? WHERE id = ?").run(nowStr, leaseId)
      this.appendEvent({ campaign_id: l.campaign_id, task_id: l.task_id, run_id: l.run_id, type: EVENTS.LEASE_RELEASED, payload: { lease_id: leaseId } }, nowStr)
      return { ok: true }
    })
  }

  activeLeaseCount(now = new Date()) {
    return this.db.prepare("SELECT COUNT(*) AS c FROM lease WHERE status = 'active' AND expires_at > ?").get(now.toISOString()).c
  }

  startRun({ campaignId, taskId, leaseId, runId, adapter, adapterVersion, lane, idempotencyKey, reusedFromRunId = null }) {
    const ts = nowIso()
    return this.tx(() => {
      const camp = this.db.prepare('SELECT status FROM campaign WHERE id = ?').get(campaignId)
      const task = this.db.prepare('SELECT * FROM task WHERE id = ?').get(taskId)
      if (!task || camp?.status === 'cancelled' || task.status === 'cancelled') {
        return { started: false, reason: 'cancelled' }
      }
      const attempt = (task.attempts ?? 0) + 1
      this.db.prepare(
        `INSERT INTO run (
          id, campaign_id, task_id, engagement_id, attempt, adapter, adapter_version, lane,
          idempotency_key, status, reused_from_run_id, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
      ).run(runId, campaignId, taskId, this.engagementId, attempt, adapter, adapterVersion, lane, idempotencyKey, reusedFromRunId, ts)
      if (leaseId) {
        this.db.prepare('UPDATE lease SET run_id = ? WHERE id = ?').run(runId, leaseId)
      }
      this.db.prepare("UPDATE task SET status = 'running', attempts = ?, last_run_id = ?, idempotency_key = ?, updated_at = ? WHERE id = ?")
        .run(attempt, runId, idempotencyKey, ts, taskId)
      this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.TASK_STARTED, payload: { attempt, adapter, lane } }, ts)
      this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.RUN_STARTED, payload: { attempt, idempotency_key: idempotencyKey } }, ts)
      return { started: true, attempt }
    })
  }

  completeRun({ campaignId, taskId, leaseId, runId, idempotencyKey = null, result, artifacts = [], reusedFromRunId = null, retryBackoff = false }) {
    const ts = nowIso()
    return this.tx(() => {
      const task = this.db.prepare('SELECT * FROM task WHERE id = ?').get(taskId)
      const camp = this.db.prepare('SELECT status FROM campaign WHERE id = ?').get(campaignId)
      const effectiveKey = idempotencyKey || task?.idempotency_key || null

      // Always release the lease
      if (leaseId) {
        this.db.prepare("UPDATE lease SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(ts, leaseId)
        this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.LEASE_RELEASED, payload: { lease_id: leaseId } }, ts)
      }

      // Check completion criteria BEFORE accepting succeeded
      let finalResult = result
      if (result.status === 'succeeded' && task && !reusedFromRunId) {
        const gate = evaluateCompletionGates(task, result, artifacts)
        if (!gate.ok) {
          finalResult = {
            ...result,
            ok: false,
            status: 'failed',
            error: { code: 'execution-failed', message: gate.reason, retryable: false, details: { gate_failed: true } },
          }
          this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.RUN_CRITERIA_FAILED, payload: { reason: gate.reason } }, ts)
        }
      }

      // Persist run artifacts & record
      for (const a of artifacts) {
        this.db.prepare(
          `INSERT INTO artifact (id, run_id, label, rel_path, sha256, size, mime, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(crypto.randomUUID(), runId, a.label, a.path, a.sha256, a.size, a.mime, ts)
      }

      // Conditional update: NEVER let a late completion overwrite a `cancelled` task/campaign!
      const taskCancelled = !task || task.status === 'cancelled' || camp?.status === 'cancelled'
      if (taskCancelled) {
        this.db.prepare(
          `UPDATE run SET status = 'late-ignored', command_display = ?, exit_code = ?,
           stdout_ref = ?, stderr_ref = ?, observations_json = ?, metrics_json = ?,
           error_json = ?, finished_at = ? WHERE id = ?`,
        ).run(
          finalResult.command?.display ?? '',
          finalResult.command?.exit_code ?? null,
          finalResult.stdout_ref ?? null,
          finalResult.stderr_ref ?? null,
          JSON.stringify(finalResult.observations || []),
          JSON.stringify(finalResult.metrics || {}),
          JSON.stringify({ code: 'cancelled', message: `Late result (${finalResult.status}) ignored after cancellation`, retryable: false }),
          ts,
          runId,
        )
        if (effectiveKey) {
          this.db.prepare("UPDATE idempotency_claim SET status = 'failed', updated_at = ? WHERE engagement_id = ? AND idempotency_key = ? AND run_id = ?")
            .run(ts, this.engagementId, effectiveKey, runId)
        }
        this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.RUN_LATE_IGNORED, payload: { original_status: finalResult.status } }, ts)
        return task?.status || 'cancelled'
      }

      this.db.prepare(
        `UPDATE run SET status = ?, reused_from_run_id = COALESCE(?, reused_from_run_id), command_display = ?,
         exit_code = ?, stdout_ref = ?, stderr_ref = ?, observations_json = ?, metrics_json = ?,
         error_json = ?, finished_at = ? WHERE id = ?`,
      ).run(
        finalResult.status,
        reusedFromRunId,
        finalResult.command?.display ?? '',
        finalResult.command?.exit_code ?? null,
        finalResult.stdout_ref ?? null,
        finalResult.stderr_ref ?? null,
        JSON.stringify(finalResult.observations || []),
        JSON.stringify(finalResult.metrics || {}),
        finalResult.error ? JSON.stringify(finalResult.error) : null,
        ts,
        runId,
      )

      if (effectiveKey && !reusedFromRunId) {
        const claimStatus = finalResult.status === 'succeeded' ? 'succeeded' : 'failed'
        this.db.prepare(
          "UPDATE idempotency_claim SET status = ?, run_id = ?, updated_at = ? WHERE engagement_id = ? AND idempotency_key = ? AND (run_id = ? OR status = 'claimed')",
        ).run(claimStatus, runId, ts, this.engagementId, effectiveKey, runId)
      }

      let nextTaskStatus = finalResult.status
      if (finalResult.status === 'succeeded') nextTaskStatus = 'succeeded'
      else if (retryBackoff) nextTaskStatus = 'ready'
      else if (finalResult.status === 'timeout') nextTaskStatus = 'failed'

      const summary = {
        run_id: runId,
        status: finalResult.status,
        reused_from_run_id: reusedFromRunId,
        observations_count: (finalResult.observations || []).length,
        stdout_ref: finalResult.stdout_ref ?? null,
        metrics: finalResult.metrics || {},
      }
      const updated = this.db.prepare(
        `UPDATE task SET status = ?, last_error_json = ?, result_summary_json = ?, updated_at = ?
         WHERE id = ? AND status IN ('leased', 'running')`,
      ).run(nextTaskStatus, finalResult.error ? JSON.stringify(finalResult.error) : null, JSON.stringify(summary), ts, taskId)

      if (updated.changes === 0) {
        this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.RUN_LATE_IGNORED, payload: { reason: 'concurrent-status-change' } }, ts)
        return this.db.prepare('SELECT status FROM task WHERE id = ?').get(taskId)?.status || nextTaskStatus
      }

      this.appendEvent({
        campaign_id: campaignId,
        task_id: taskId,
        run_id: runId,
        type: EVENTS.RUN_FINISHED,
        payload: { status: finalResult.status, reused_from_run_id: reusedFromRunId, error: finalResult.error },
      }, ts)

      if (reusedFromRunId) {
        this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.RUN_REUSED_IDEMPOTENT, payload: { reused_from_run_id: reusedFromRunId } }, ts)
      }

      if (finalResult.status === 'succeeded' && !reusedFromRunId) {
        this.db.prepare(
          `INSERT INTO outbox (campaign_id, task_id, run_id, kind, payload_json, status, attempts, created_at, updated_at)
           VALUES (?, ?, ?, 'intel_loopback', ?, 'pending', 0, ?, ?)`,
        ).run(campaignId, taskId, runId, JSON.stringify({ task_key: task.task_key, lane: task.lane, observations: finalResult.observations || [] }), ts, ts)
      }

      if (retryBackoff) {
        this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.TASK_WAITING_RETRY, payload: { error: finalResult.error } }, ts)
        this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: EVENTS.TASK_READY, payload: { retry: true } }, ts)
      } else {
        const evt = nextTaskStatus === 'succeeded'
          ? EVENTS.TASK_SUCCEEDED
          : nextTaskStatus === 'blocked'
            ? EVENTS.TASK_BLOCKED
            : nextTaskStatus === 'cancelled'
              ? EVENTS.TASK_CANCELLED
              : EVENTS.TASK_FAILED
        this.appendEvent({ campaign_id: campaignId, task_id: taskId, run_id: runId, type: evt, payload: { error: finalResult.error } }, ts)
      }

      this.refreshReadyAndBlocked(campaignId, ts)
      this.maybeFinalizeCampaign(campaignId, ts)
      return nextTaskStatus
    })
  }

  transitionTask(taskId, toStatus, eventType, payload = {}) {
    const ts = nowIso()
    return this.tx(() => {
      const task = this.db.prepare('SELECT * FROM task WHERE id = ?').get(taskId)
      if (!task) throw new ExecutionError('invalid-input', `Task not found: ${taskId}`)
      if (toStatus === 'ready') {
        this.db.prepare("UPDATE task SET status = 'ready', last_error_json = NULL, updated_at = ? WHERE id = ?").run(ts, taskId)
        if (task.idempotency_key) {
          this.db.prepare("UPDATE idempotency_claim SET status = 'failed', updated_at = ? WHERE engagement_id = ? AND idempotency_key = ? AND status IN ('needs-reconcile','claimed')")
            .run(ts, this.engagementId, task.idempotency_key)
        }
      } else {
        this.db.prepare('UPDATE task SET status = ?, updated_at = ? WHERE id = ?').run(toStatus, ts, taskId)
        if (toStatus === 'cancelled') {
          this.db.prepare("UPDATE lease SET status = 'released', released_at = ? WHERE task_id = ? AND status = 'active'").run(ts, taskId)
        }
      }
      this.appendEvent({ campaign_id: task.campaign_id, task_id: taskId, type: eventType, payload }, ts)
      this.refreshReadyAndBlocked(task.campaign_id, ts)
      this.maybeFinalizeCampaign(task.campaign_id, ts)
      return this.getTask(taskId)
    })
  }

  refreshReadyAndBlocked(campaignId, ts = nowIso()) {
    const tasks = this.db.prepare('SELECT * FROM task WHERE campaign_id = ?').all(campaignId)
    const byId = new Map(tasks.map((t) => [t.id, t]))
    const depsByTask = new Map()
    for (const d of this.db.prepare('SELECT task_id, depends_on_task_id FROM task_dependency WHERE campaign_id = ?').all(campaignId)) {
      if (!depsByTask.has(d.task_id)) depsByTask.set(d.task_id, [])
      depsByTask.get(d.task_id).push(byId.get(d.depends_on_task_id))
    }
    let changed = true
    while (changed) {
      changed = false
      for (const t of tasks) {
        if (t.status !== 'draft') continue
        const verdict = evaluateDependencies(t, depsByTask.get(t.id) || [])
        if (verdict === 'ready') {
          t.status = 'ready'
          this.db.prepare("UPDATE task SET status = 'ready', updated_at = ? WHERE id = ?").run(ts, t.id)
          this.appendEvent({ campaign_id: campaignId, task_id: t.id, type: EVENTS.TASK_READY, payload: { task_key: t.task_key } }, ts)
          changed = true
        } else if (verdict === 'blocked') {
          t.status = 'blocked'
          this.db.prepare("UPDATE task SET status = 'blocked', updated_at = ? WHERE id = ?").run(ts, t.id)
          this.appendEvent({ campaign_id: campaignId, task_id: t.id, type: EVENTS.TASK_BLOCKED, payload: { task_key: t.task_key, reason: 'upstream-failed' } }, ts)
          changed = true
        }
      }
    }
  }

  maybeFinalizeCampaign(campaignId, ts = nowIso()) {
    const camp = this.db.prepare('SELECT * FROM campaign WHERE id = ?').get(campaignId)
    if (!camp || camp.status !== 'running') return
    const tasks = this.db.prepare('SELECT status FROM task WHERE campaign_id = ?').all(campaignId)
    const terminal = new Set(['succeeded', 'failed', 'blocked', 'skipped', 'cancelled'])
    if (tasks.length === 0) return
    if (tasks.every((t) => terminal.has(t.status))) {
      const allOk = tasks.every((t) => t.status === 'succeeded' || t.status === 'skipped')
      const finalStatus = allOk ? 'succeeded' : 'failed'
      this.db.prepare('UPDATE campaign SET status = ?, finished_at = ?, updated_at = ? WHERE id = ?').run(finalStatus, ts, ts, campaignId)
      this.appendEvent({ campaign_id: campaignId, type: EVENTS.CAMPAIGN_COMPLETED, payload: { status: finalStatus } }, ts)
      return
    }
    // If nothing is ready/draft/leased/running and at least one needs-reconcile or stale -> mark paused cleanly
    const active = new Set(['draft', 'ready', 'leased', 'running'])
    if (!tasks.some((t) => active.has(t.status)) && tasks.some((t) => ['needs-reconcile', 'stale'].includes(t.status))) {
      this.db.prepare("UPDATE campaign SET status = 'paused', updated_at = ? WHERE id = ?").run(ts, campaignId)
      this.appendEvent({ campaign_id: campaignId, type: EVENTS.CAMPAIGN_PAUSED, payload: { reason: 'awaiting-reconcile' } }, ts)
    }
  }

  recoverOnStartup(now = new Date(), { forceAllActive = false } = {}) {
    const nowStr = now.toISOString()
    return this.tx(() => {
      const report = { expired_leases: [], requeued_tasks: [], stale_tasks: [], needs_reconcile_tasks: [], untouched_succeeded: 0 }
      report.untouched_succeeded = this.db.prepare("SELECT COUNT(*) AS c FROM task WHERE status = 'succeeded'").get().c

      const leases = forceAllActive
        ? this.db.prepare("SELECT * FROM lease WHERE status = 'active'").all()
        : this.db.prepare("SELECT * FROM lease WHERE status = 'active' AND expires_at <= ?").all(nowStr)

      const touchedCampaigns = new Set()
      for (const l of leases) {
        touchedCampaigns.add(l.campaign_id)
        this.db.prepare("UPDATE lease SET status = 'expired', released_at = ? WHERE id = ?").run(nowStr, l.id)
        this.appendEvent({ campaign_id: l.campaign_id, task_id: l.task_id, run_id: l.run_id, type: EVENTS.LEASE_EXPIRED, payload: { lease_id: l.id, recovery: true } }, nowStr)
        report.expired_leases.push(l.id)

        const task = this.db.prepare('SELECT * FROM task WHERE id = ?').get(l.task_id)
        if (!task || ['succeeded', 'cancelled', 'failed', 'skipped'].includes(task.status)) continue
        const run = l.run_id ? this.db.prepare('SELECT * FROM run WHERE id = ?').get(l.run_id) : null

        if (run && run.status === 'running') {
          this.db.prepare("UPDATE run SET status = 'needs-reconcile', error_json = ?, finished_at = ? WHERE id = ?").run(
            JSON.stringify({ code: 'execution-failed', message: 'Host restarted while run was in flight', retryable: false }),
            nowStr,
            run.id,
          )
          this.db.prepare("UPDATE task SET status = 'needs-reconcile', updated_at = ? WHERE id = ?").run(nowStr, task.id)
          this.db.prepare("UPDATE idempotency_claim SET status = 'needs-reconcile', updated_at = ? WHERE engagement_id = ? AND idempotency_key = ?")
            .run(nowStr, this.engagementId, run.idempotency_key)
          this.appendEvent({ campaign_id: task.campaign_id, task_id: task.id, run_id: run.id, type: EVENTS.TASK_NEEDS_RECONCILE, payload: { reason: 'host-restart-inflight' } }, nowStr)
          report.needs_reconcile_tasks.push(task.id)
        } else if (task.status === 'leased' || task.status === 'running') {
          // Lease-only (never ran adapter): mark stale (and safe to retry/requeue cleanly)
          this.db.prepare("UPDATE task SET status = 'stale', updated_at = ? WHERE id = ?").run(nowStr, task.id)
          this.appendEvent({ campaign_id: task.campaign_id, task_id: task.id, type: EVENTS.TASK_STALE, payload: { lease_id: l.id } }, nowStr)
          report.stale_tasks.push(task.id)
        }
      }

      const orphanRunning = this.db.prepare("SELECT * FROM task WHERE status IN ('running', 'leased')").all()
      for (const task of orphanRunning) {
        const hasLiveLease = this.db.prepare("SELECT COUNT(*) AS c FROM lease WHERE task_id = ? AND status = 'active' AND expires_at > ?").get(task.id, nowStr).c > 0
        if (hasLiveLease) continue
        if (forceAllActive) {
          touchedCampaigns.add(task.campaign_id)
          const next = task.status === 'running' ? 'needs-reconcile' : 'stale'
          this.db.prepare('UPDATE task SET status = ?, updated_at = ? WHERE id = ?').run(next, nowStr, task.id)
          this.appendEvent({
            campaign_id: task.campaign_id,
            task_id: task.id,
            run_id: task.last_run_id,
            type: next === 'needs-reconcile' ? EVENTS.TASK_NEEDS_RECONCILE : EVENTS.TASK_STALE,
            payload: { reason: 'orphan-after-restart' },
          }, nowStr)
          if (next === 'needs-reconcile') report.needs_reconcile_tasks.push(task.id)
          else report.stale_tasks.push(task.id)
        }
      }

      for (const cid of touchedCampaigns) this.maybeFinalizeCampaign(cid, nowStr)
      return report
    })
  }
}

export class GlobalRuntimeStore {
  constructor(redteamRoot) {
    this.root = path.resolve(redteamRoot)
    fs.mkdirSync(this.root, { recursive: true })
    this.dbPath = path.join(this.root, 'runtime-global.db')
    this.db = new DatabaseSync(this.dbPath)
    migrateGlobalRuntimeDb(this.db)
  }

  close() {
    try { this.db.close() } catch { /* ignore */ }
  }

  bindSession(rootSessionId, engagementId, boundBySessionId = null) {
    const ts = nowIso()
    this.db.prepare(
      `INSERT INTO session_binding (root_session_id, engagement_id, bound_by_session_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(root_session_id) DO UPDATE SET
         engagement_id = excluded.engagement_id,
         bound_by_session_id = excluded.bound_by_session_id,
         updated_at = excluded.updated_at`,
    ).run(String(rootSessionId), String(engagementId), boundBySessionId ? String(boundBySessionId) : null, ts)
    return this.getBinding(rootSessionId)
  }

  getBinding(rootSessionId) {
    if (!rootSessionId) return null
    return this.db.prepare('SELECT * FROM session_binding WHERE root_session_id = ?').get(String(rootSessionId)) || null
  }

  listBindings() {
    return this.db.prepare('SELECT * FROM session_binding ORDER BY updated_at DESC').all()
  }

  saveAdapterHealth(adapterId, info = {}) {
    const ts = nowIso()
    this.db.prepare(
      `INSERT INTO adapter_health (adapter_id, version, ok, lanes_json, capabilities_json, detail_json, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(adapter_id) DO UPDATE SET
         version = excluded.version, ok = excluded.ok, lanes_json = excluded.lanes_json,
         capabilities_json = excluded.capabilities_json, detail_json = excluded.detail_json,
         checked_at = excluded.checked_at`,
    ).run(
      String(adapterId),
      info.version ? String(info.version) : null,
      info.ok ? 1 : 0,
      JSON.stringify(info.lanes || []),
      JSON.stringify(info.capabilities || []),
      JSON.stringify(info.detail || {}),
      ts,
    )
  }

  listAdapterHealth() {
    return this.db.prepare('SELECT * FROM adapter_health ORDER BY adapter_id').all().map((r) => ({
      ...r,
      ok: r.ok === 1,
      lanes: parseJson(r.lanes_json, []),
      capabilities: parseJson(r.capabilities_json, []),
      detail: parseJson(r.detail_json, {}),
    }))
  }
}
