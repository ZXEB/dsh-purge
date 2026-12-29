/**
 * Runtime v2 scheduler:
 * - Real cancellation: calls `adapter.cancel(runId)` + AbortController signal; shutdown awaits active runs
 * - Periodic lease heartbeat during execution (`leaseTtlMs / 3`), cleaned up in `finally`
 * - Effective mode = stricter of global `runtimeMode` and `campaign.mode`; shadow finishes as `simulated`
 * - `resume` validates runtime mode BEFORE mutating campaign status
 * - Atomic `claimIdempotency` using resolved adapter + version + env_refs
 * - Scope enforcement on input target & post-parse observations
 * - Durable outbox drain after task completion (never swallows errors silently)
 * - Unbounded safe worker loop until settled/paused/cancelled (no silent 20-wave stop)
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { EVENTS } from './events.js'
import { buildIdempotencyKey, buildToolRequest, validateToolResult } from '../execution/contract.js'
import { ExecutionError, normalizeError } from '../execution/errors.js'
import { EvidenceWriter } from '../evidence/artifacts.js'
import { assertTargetInScope, filterObservationsByScope } from '../evidence/scope-ingest.js'

const MODE_RANK = { off: 0, shadow: 1, fixture: 2, canary: 3, active: 4 }

export function effectiveModeOf(globalMode, campaignMode) {
  const g = MODE_RANK[globalMode] ?? 0
  const c = MODE_RANK[campaignMode] ?? MODE_RANK[globalMode] ?? 0
  if (g === 0 || c === 0) return 'off'
  return g <= c ? globalMode : campaignMode
}

export class CampaignScheduler {
  constructor(opts) {
    this.store = opts.store
    this.router = opts.router
    this.evidence = new EvidenceWriter(opts.engagementDir)
    this.getRuntimeMode = opts.getRuntimeMode || (() => 'fixture')
    this.getExecutionLimit = opts.getExecutionLimit || (() => 3)
    this.leaseTtlMs = opts.leaseTtlMs || 30_000
    this.onTaskSucceeded = typeof opts.onTaskSucceeded === 'function' ? opts.onTaskSucceeded : null
    this.activeRuns = new Map() // runId -> { controller, adapter, taskId, campaignId, promise }
  }

  _effectiveMode(campaign) {
    return effectiveModeOf(this.getRuntimeMode(), campaign?.mode || this.getRuntimeMode())
  }

  start(campaignId) {
    const camp = this.store.getCampaign(campaignId)
    if (!camp) throw new ExecutionError('invalid-input', `Campaign not found: ${campaignId}`)
    const mode = this._effectiveMode(camp)
    if (mode === 'off') throw new ExecutionError('adapter-unavailable', 'Runtime v2 is disabled (runtimeMode=off)')
    return this.store.setCampaignStatus(campaignId, 'running', EVENTS.CAMPAIGN_STARTED, { runtime_mode: mode, campaign_mode: camp.mode })
  }

  pause(campaignId) {
    return this.store.setCampaignStatus(campaignId, 'paused', EVENTS.CAMPAIGN_PAUSED)
  }

  resume(campaignId) {
    const camp = this.store.getCampaign(campaignId)
    if (!camp) throw new ExecutionError('invalid-input', `Campaign not found: ${campaignId}`)
    const mode = this._effectiveMode(camp)
    if (mode === 'off') throw new ExecutionError('adapter-unavailable', 'Runtime v2 is disabled (runtimeMode=off)')
    return this.store.setCampaignStatus(campaignId, 'running', EVENTS.CAMPAIGN_RESUMED, { runtime_mode: mode })
  }

  async _abortRunEntry(runId, entry) {
    try { entry.controller.abort(new ExecutionError('cancelled', `Run ${runId} cancelled`)) } catch { /* ignore */ }
    try {
      if (entry.adapter && typeof entry.adapter.cancel === 'function') {
        await entry.adapter.cancel(runId)
      }
    } catch { /* best effort */ }
  }

  async cancel(campaignId) {
    const camp = this.store.getCampaign(campaignId)
    if (!camp) throw new ExecutionError('invalid-input', `Campaign not found: ${campaignId}`)
    const toAbort = []
    for (const [runId, entry] of this.activeRuns) {
      if (entry.campaignId === campaignId) toAbort.push([runId, entry])
    }
    for (const t of camp.tasks) {
      if (['draft', 'ready', 'leased', 'running', 'stale', 'needs-reconcile'].includes(t.status)) {
        this.store.transitionTask(t.id, 'cancelled', EVENTS.TASK_CANCELLED, { reason: 'campaign-cancelled' })
      }
    }
    const updated = this.store.setCampaignStatus(campaignId, 'cancelled', EVENTS.CAMPAIGN_CANCELLED)
    await Promise.all(toAbort.map(([rid, entry]) => this._abortRunEntry(rid, entry)))
    return updated
  }

  async cancelTask(taskId, reason = 'manual-cancel') {
    const toAbort = []
    for (const [runId, entry] of this.activeRuns) {
      if (entry.taskId === taskId) toAbort.push([runId, entry])
    }
    const updated = this.store.transitionTask(taskId, 'cancelled', EVENTS.TASK_CANCELLED, { reason })
    await Promise.all(toAbort.map(([rid, entry]) => this._abortRunEntry(rid, entry)))
    return updated
  }

  async shutdown() {
    const entries = [...this.activeRuns.entries()]
    await Promise.all(entries.map(([rid, entry]) => this._abortRunEntry(rid, entry)))
    await Promise.allSettled(entries.map(([, entry]) => entry.promise))
  }

  retryTask(taskId) {
    return this.store.transitionTask(taskId, 'ready', EVENTS.TASK_READY, { manual_retry: true })
  }

  skipTask(taskId, reason = 'manual-skip') {
    return this.store.transitionTask(taskId, 'skipped', EVENTS.TASK_SKIPPED, { reason })
  }

  reconcileTask(taskId, verdict = 'retry', note = '') {
    if (verdict === 'succeeded') {
      return this.store.transitionTask(taskId, 'succeeded', EVENTS.TASK_RECONCILED, { verdict, note })
    }
    if (verdict === 'failed') {
      return this.store.transitionTask(taskId, 'failed', EVENTS.TASK_RECONCILED, { verdict, note })
    }
    return this.store.transitionTask(taskId, 'ready', EVENTS.TASK_RECONCILED, { verdict: 'retry', note })
  }

  async drainOutbox() {
    if (!this.onTaskSucceeded) return { processed: 0, failed: 0 }
    const items = this.store.listPendingOutbox(50)
    let processed = 0
    let failed = 0
    for (const item of items) {
      try {
        const task = this.store.getTask(item.task_id)
        await this.onTaskSucceeded({
          campaignId: item.campaign_id,
          task,
          runId: item.run_id,
          result: { ok: true, observations: item.payload?.observations || [] },
          store: this.store,
        })
        this.store.markOutbox(item.id, 'done')
        this.store.appendEvent({ campaign_id: item.campaign_id, task_id: item.task_id, run_id: item.run_id, type: EVENTS.OUTBOX_PROCESSED, payload: { outbox_id: item.id } })
        processed += 1
      } catch (err) {
        const msg = err && err.message ? err.message : String(err)
        this.store.markOutbox(item.id, 'failed', msg)
        this.store.appendEvent({ campaign_id: item.campaign_id, task_id: item.task_id, run_id: item.run_id, type: EVENTS.OUTBOX_FAILED, payload: { outbox_id: item.id, error: msg } })
        failed += 1
      }
    }
    return { processed, failed }
  }

  async step(campaignId, { owner = 'scheduler', rootSessionId = null } = {}) {
    const camp = this.store.getCampaign(campaignId)
    if (!camp) throw new ExecutionError('invalid-input', `Campaign not found: ${campaignId}`)
    const mode = this._effectiveMode(camp)
    if (mode === 'off') throw new ExecutionError('adapter-unavailable', 'Runtime v2 is disabled (runtimeMode=off)')
    if (camp.status !== 'running') {
      return { campaign_id: campaignId, status: camp.status, executed: [], simulated: [] }
    }

    const ready = camp.tasks.filter((t) => t.status === 'ready')
    if (mode === 'shadow') {
      const simulated = ready.map((t) => {
        this.store.appendEvent({
          campaign_id: campaignId,
          task_id: t.id,
          type: EVENTS.SHADOW_SIMULATED,
          payload: { task_key: t.task_key, capability: t.capability, lane: t.lane },
        })
        return { task_id: t.id, task_key: t.task_key, capability: t.capability, lane: t.lane, action: 'would-run' }
      })
      this.store.setCampaignStatus(campaignId, 'simulated', EVENTS.CAMPAIGN_SIMULATED, { simulated_count: simulated.length })
      return { campaign_id: campaignId, status: 'simulated', executed: [], simulated }
    }

    const limit = Math.max(1, Number(this.getExecutionLimit()) || 3)
    const toRun = []
    for (const task of ready) {
      const acq = this.store.acquireLease({ campaignId, taskId: task.id, owner, limit, ttlMs: this.leaseTtlMs })
      if (!acq.acquired) break
      toRun.push({ task, leaseId: acq.lease_id })
    }

    const executed = await Promise.all(toRun.map(({ task, leaseId }) =>
      this._executeOne({ campaignId, campaign: camp, task, leaseId, mode, rootSessionId }),
    ))
    await this.drainOutbox()

    return {
      campaign_id: campaignId,
      status: this.store.getCampaign(campaignId)?.status ?? camp.status,
      executed,
      simulated: [],
    }
  }

  async runUntilSettled(campaignId, { maxWaves = 1000, owner = 'scheduler', rootSessionId = null } = {}) {
    const camp0 = this.store.getCampaign(campaignId)
    if (!camp0) throw new ExecutionError('invalid-input', `Campaign not found: ${campaignId}`)
    const mode = this._effectiveMode(camp0)
    if (mode === 'off') throw new ExecutionError('adapter-unavailable', 'Runtime v2 is disabled (runtimeMode=off)')
    if (camp0.status === 'draft') {
      this.start(campaignId)
    }

    const waves = []
    let truncated = false
    for (let i = 0; i < maxWaves; i++) {
      const res = await this.step(campaignId, { owner, rootSessionId })
      waves.push(res)
      if (mode === 'shadow' || res.status === 'simulated') break
      if (res.executed.length === 0) break
      if (['succeeded', 'failed', 'cancelled', 'paused', 'simulated'].includes(res.status)) break
      if (i === maxWaves - 1) truncated = true
    }

    const finalCamp = this.store.getCampaign(campaignId)
    return {
      campaign: finalCamp,
      settled: ['succeeded', 'failed', 'cancelled', 'simulated'].includes(finalCamp?.status),
      truncated,
      waves: waves.length,
      total_executed: waves.reduce((sum, w) => sum + w.executed.length, 0),
      shadow_simulated: waves.flatMap((w) => w.simulated),
    }
  }

  async _executeOne({ campaignId, campaign, task, leaseId, mode, rootSessionId }) {
    const scopeSeeds = campaign?.plan?.scope_seeds || null
    const runId = crypto.randomUUID()

    // 1. Resolve adapter + version BEFORE building final idempotency key.
    let resolved
    try {
      const inputTarget = task.input?.target || null
      if (inputTarget && scopeSeeds && mode !== 'fixture') {
        assertTargetInScope(inputTarget, scopeSeeds, false)
      }
      resolved = this.router.resolve({
        adapterId: task.adapter || undefined,
        capability: task.capability,
        lane: task.lane,
        binary: task.input?.binary || null,
        tool: task.input?.tool || null,
        runtimeMode: mode,
      })
    } catch (err) {
      const e = normalizeError(err, 'adapter-unavailable')
      const fallbackKey = task.idempotency_key || buildIdempotencyKey({
        engagement_id: this.store.engagementId,
        adapter: task.adapter || 'unresolved',
        adapter_version: '0.0.0',
        capability: task.capability,
        lane: task.lane,
        input: task.input,
      })
      this.store.startRun({
        campaignId,
        taskId: task.id,
        leaseId,
        runId,
        adapter: task.adapter || 'unresolved',
        adapterVersion: '0.0.0',
        lane: task.lane,
        idempotencyKey: fallbackKey,
      })
      const blockedResult = validateToolResult({
        ok: false,
        status: 'blocked',
        run_id: runId,
        error: e,
        command: { display: '', exit_code: null },
      })
      this.store.completeRun({ campaignId, taskId: task.id, leaseId, runId, idempotencyKey: fallbackKey, result: blockedResult })
      return { task_id: task.id, task_key: task.task_key, run_id: runId, status: 'blocked', error: e }
    }

    const { adapter, descriptor } = resolved
    const envRefs = Array.isArray(task.input?.env_refs) ? task.input.env_refs : []
    const idempotencyKey = task.idempotency_key || buildIdempotencyKey({
      engagement_id: this.store.engagementId,
      adapter: descriptor.id,
      adapter_version: descriptor.version,
      capability: task.capability,
      lane: task.lane,
      env_refs: envRefs,
      input: task.input,
    })

    // 2. Atomic idempotency claim: prevents two concurrent wave tasks from double-executing!
    const claim = this.store.claimIdempotency({ idempotencyKey, taskId: task.id, runId })
    if (claim.action === 'reuse') {
      const prior = claim.run
      const started = this.store.startRun({
        campaignId,
        taskId: task.id,
        leaseId,
        runId,
        adapter: prior.adapter,
        adapterVersion: prior.adapter_version,
        lane: prior.lane,
        idempotencyKey,
        reusedFromRunId: prior.id,
      })
      if (!started.started) {
        this.store.releaseLease(leaseId)
        return { task_id: task.id, task_key: task.task_key, run_id: runId, status: 'cancelled' }
      }
      const reusedResult = validateToolResult({
        ok: true,
        status: 'succeeded',
        run_id: runId,
        command: { display: prior.command_display || '', exit_code: prior.exit_code ?? 0 },
        stdout_ref: prior.stdout_ref,
        stderr_ref: prior.stderr_ref,
        observations: prior.observations || [],
        metrics: { ...(prior.metrics || {}), duration_ms: 0 },
        error: null,
        adapter_version: prior.adapter_version,
      })
      this.store.completeRun({
        campaignId,
        taskId: task.id,
        leaseId,
        runId,
        idempotencyKey,
        result: reusedResult,
        artifacts: [],
        reusedFromRunId: prior.id,
      })
      return { task_id: task.id, task_key: task.task_key, run_id: runId, status: 'succeeded', reused_from_run_id: prior.id }
    }
    if (claim.action === 'wait') {
      this.store.releaseLease(leaseId)
      const status = this.store.transitionTask(task.id, 'blocked', EVENTS.TASK_BLOCKED, {
        reason: 'idempotency-claim-inflight',
        idempotency_key: idempotencyKey,
        owner_run_id: claim.claim?.run_id || null,
      })
      return { task_id: task.id, task_key: task.task_key, run_id: null, status: status.status, dedup_blocked: true }
    }

    const controller = new AbortController()
    const request = buildToolRequest({
      task_id: task.id,
      run_id: runId,
      engagement_id: this.store.engagementId,
      adapter: descriptor.id,
      adapter_version: descriptor.version,
      capability: task.capability,
      input: task.input,
      execution: {
        lane: task.lane,
        timeout_ms: task.timeout_ms,
        max_output_bytes: task.max_output_bytes,
        retry_limit: task.retry_limit,
        idempotency_key: idempotencyKey,
      },
      context: {
        root_session_id: rootSessionId,
        workdir: this.evidence.engagementDir,
        env_refs: envRefs,
        scope_seeds: scopeSeeds,
        artifact_dir: `runs/${runId}`,
      },
      signal: controller.signal,
    })

    const started = this.store.startRun({
      campaignId,
      taskId: task.id,
      leaseId,
      runId,
      adapter: descriptor.id,
      adapterVersion: descriptor.version,
      lane: task.lane,
      idempotencyKey,
    })
    if (!started.started) {
      this.store.releaseLease(leaseId)
      return { task_id: task.id, task_key: task.task_key, run_id: runId, status: 'cancelled' }
    }
    const attempt = started.attempt

    // 3. Lease heartbeat while executing.
    const hbIntervalMs = Math.max(50, Math.floor(this.leaseTtlMs / 3))
    const hbTimer = setInterval(() => {
      if (!this.store.closed) {
        try { this.store.heartbeatLease(leaseId, this.leaseTtlMs) } catch { /* ignore */ }
      }
    }, hbIntervalMs)

    const execPromise = (async () => {
      let result
      try {
        result = await adapter.invoke(request)
      } catch (err) {
        result = validateToolResult({
          ok: false,
          status: 'failed',
          run_id: runId,
          error: normalizeError(err, 'execution-failed'),
          adapter_version: descriptor.version,
        })
      }
      return result
    })()

    this.activeRuns.set(runId, { controller, adapter, taskId: task.id, campaignId, promise: execPromise })
    let result
    try {
      result = await execPromise
    } finally {
      clearInterval(hbTimer)
      this.activeRuns.delete(runId)
    }

    // Post-parse scope filtering on observations
    if (scopeSeeds && Array.isArray(result.observations) && result.observations.length > 0) {
      const filtered = filterObservationsByScope(result.observations, scopeSeeds, false)
      result = { ...result, observations: filtered.accepted }
      if (filtered.rejected.length > 0 && !this.store.closed) {
        this.store.appendEvent({
          campaign_id: campaignId,
          task_id: task.id,
          run_id: runId,
          type: EVENTS.SCOPE_REJECTED,
          payload: { rejected: filtered.rejected },
        })
      }
    }

    // Always persist full raw artifacts BEFORE marking run/task finished (cleanup spool dir after copy).
    const raw = result._raw || {
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(result.error?.message || '', 'utf8'),
      commandDisplay: result.command?.display || '',
    }
    let saved
    try {
      saved = this.evidence.writeRunArtifacts(request, raw, result)
    } finally {
      if (raw.spoolDir) {
        try { fs.rmSync(raw.spoolDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
    const finalResult = saved.result || result

    if (this.store.closed) {
      return { task_id: task.id, task_key: task.task_key, run_id: runId, status: 'cancelled', closed: true }
    }

    const canRetry = !finalResult.ok
      && finalResult.status !== 'cancelled'
      && finalResult.status !== 'blocked'
      && Boolean(finalResult.error?.retryable)
      && attempt <= task.retry_limit

    const finalTaskStatus = this.store.completeRun({
      campaignId,
      taskId: task.id,
      leaseId,
      runId,
      idempotencyKey,
      result: finalResult,
      artifacts: saved.artifacts,
      retryBackoff: canRetry,
    })

    return {
      task_id: task.id,
      task_key: task.task_key,
      run_id: runId,
      status: finalTaskStatus,
      reused_from_run_id: null,
      error: finalResult.error,
    }
  }
}
