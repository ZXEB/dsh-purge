/**
 * Campaign DAG validator, topological sorter, and propagation rules.
 * Preserves max_output_bytes, env_refs, and explicit null idempotency key when adapter is unresolved
 * so the scheduler computes the final key using the resolved adapter & version.
 */
import crypto from 'node:crypto'
import { ExecutionError } from '../execution/errors.js'
import { DEFAULT_MAX_OUTPUT_BYTES, DEFAULT_TIMEOUT_MS, LANES } from '../execution/contract.js'

export const JOIN_POLICIES = Object.freeze(['all', 'any'])

export function validateAndCompilePlan({ engagementId, name, tasks = [], mode = 'fixture', scope_seeds = null }) {
  if (!engagementId || typeof engagementId !== 'string') {
    throw new ExecutionError('invalid-input', 'engagementId is required')
  }
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new ExecutionError('invalid-input', 'Campaign plan requires at least one task')
  }

  const byKey = new Map()
  const compiled = []

  for (const raw of tasks) {
    const taskKey = String(raw.task_key || raw.id || '').trim()
    if (!taskKey) throw new ExecutionError('invalid-input', 'Each task requires task_key')
    if (byKey.has(taskKey)) throw new ExecutionError('invalid-input', `Duplicate task_key: ${taskKey}`)
    const capability = String(raw.capability || '').trim()
    if (!capability) throw new ExecutionError('invalid-input', `Task "${taskKey}" requires capability`)
    const lane = String(raw.lane || (raw.adapter === 'fixture' || mode === 'fixture' || mode === 'shadow' ? 'fixture' : 'vps-active')).trim()
    if (!LANES.includes(lane)) throw new ExecutionError('invalid-input', `Task "${taskKey}" has invalid lane: ${lane}`)
    const joinPolicy = String(raw.join_policy || 'all').trim().toLowerCase()
    if (!JOIN_POLICIES.includes(joinPolicy)) {
      throw new ExecutionError('invalid-input', `Task "${taskKey}" has invalid join_policy: ${joinPolicy}`)
    }
    const dependsOn = Array.isArray(raw.depends_on)
      ? [...new Set(raw.depends_on.map((d) => String(d).trim()).filter(Boolean))]
      : []
    const input = raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input) ? raw.input : {}
    const adapter = raw.adapter ? String(raw.adapter).trim() : (lane === 'fixture' ? 'fixture' : null)

    const item = {
      id: crypto.randomUUID(),
      task_key: taskKey,
      role: String(raw.role || 'recon').trim(),
      capability,
      adapter,
      lane,
      join_policy: joinPolicy,
      depends_on: dependsOn,
      input,
      success_criteria: raw.success_criteria && typeof raw.success_criteria === 'object' ? raw.success_criteria : {},
      evidence_requirements: Array.isArray(raw.evidence_requirements) ? raw.evidence_requirements : [],
      timeout_ms: Number.isFinite(Number(raw.timeout_ms)) && Number(raw.timeout_ms) > 0 ? Math.floor(Number(raw.timeout_ms)) : DEFAULT_TIMEOUT_MS,
      max_output_bytes: Number.isFinite(Number(raw.max_output_bytes)) && Number(raw.max_output_bytes) > 0 ? Math.floor(Number(raw.max_output_bytes)) : DEFAULT_MAX_OUTPUT_BYTES,
      retry_limit: Number.isFinite(Number(raw.retry_limit)) && Number(raw.retry_limit) >= 0 ? Math.floor(Number(raw.retry_limit)) : 1,
      idempotency_key: raw.idempotency_key ? String(raw.idempotency_key) : null,
      next_on_success: raw.next_on_success ? String(raw.next_on_success) : null,
      next_on_failure: raw.next_on_failure ? String(raw.next_on_failure) : null,
    }
    byKey.set(taskKey, item)
    compiled.push(item)
  }

  const inDegree = new Map()
  const outgoing = new Map()
  for (const t of compiled) {
    inDegree.set(t.task_key, 0)
    outgoing.set(t.task_key, [])
  }
  for (const t of compiled) {
    for (const dep of t.depends_on) {
      if (dep === t.task_key) {
        throw new ExecutionError('invalid-input', `Self-dependency detected on task "${t.task_key}"`)
      }
      if (!byKey.has(dep)) {
        throw new ExecutionError('invalid-input', `Task "${t.task_key}" depends on unknown task "${dep}"`)
      }
      outgoing.get(dep).push(t.task_key)
      inDegree.set(t.task_key, inDegree.get(t.task_key) + 1)
    }
  }

  const queue = []
  for (const [k, deg] of inDegree) if (deg === 0) queue.push(k)
  queue.sort()
  const order = []
  while (queue.length > 0) {
    const key = queue.shift()
    order.push(key)
    for (const nxt of outgoing.get(key)) {
      const nd = inDegree.get(nxt) - 1
      inDegree.set(nxt, nd)
      if (nd === 0) queue.push(nxt)
    }
    queue.sort()
  }

  if (order.length !== compiled.length) {
    const stuck = compiled.filter((t) => !order.includes(t.task_key)).map((t) => t.task_key)
    throw new ExecutionError('invalid-input', `Cycle detected in campaign DAG involving: ${stuck.join(', ')}`, {
      details: { cycle_tasks: stuck },
    })
  }

  return {
    engagement_id: engagementId,
    name: String(name || `campaign-${new Date().toISOString().slice(0, 10)}`),
    mode,
    scope_seeds: Array.isArray(scope_seeds) ? scope_seeds : null,
    tasks: compiled,
    topo_order: order,
  }
}

export function evaluateDependencies(task, depTasks) {
  if (!depTasks || depTasks.length === 0) return 'ready'
  const statuses = depTasks.map((d) => d.status)
  const terminalFail = new Set(['failed', 'blocked', 'cancelled', 'skipped'])

  if (task.join_policy === 'any') {
    if (statuses.some((s) => s === 'succeeded')) return 'ready'
    if (statuses.every((s) => terminalFail.has(s))) return 'blocked'
    return 'waiting'
  }
  if (statuses.every((s) => s === 'succeeded')) return 'ready'
  if (statuses.some((s) => terminalFail.has(s))) return 'blocked'
  return 'waiting'
}
