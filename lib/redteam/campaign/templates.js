/**
 * Campaign methodology templates, strict per-adapter input compilation,
 * hypothesis-driven verification, and intelligence loopback rules.
 */
import crypto from 'node:crypto'
import { ExecutionError } from '../execution/errors.js'

export const VERIFICATION_VERDICTS = Object.freeze(['confirmed', 'false-positive', 'candidate'])

/**
 * Compile capability inputs strictly matching each adapter contract:
 * - VPS tasks always receive `remote_argv` array
 * - CLI tasks receive `args` array (bound to registered command spec)
 * - MCP tasks receive `tool` + `arguments`
 * - Fixture tasks receive `{ target, phase }`
 */
export function compileTaskInputForAdapter({ adapter, capability, target, phase, extra = {} }) {
  const t = String(target || '').trim()
  if (!t) throw new ExecutionError('invalid-input', `Task capability "${capability}" requires target`)

  if (adapter === 'fixture') {
    return { target: t, phase, ...extra }
  }
  if (adapter === 'vps') {
    const argvByCap = {
      'recon.active-scan': ['nmap', '-sV', '-Pn', t],
      'web.fingerprint': ['httpx', '-u', t, '-silent', '-json'],
      'vuln.nuclei-scan': ['nuclei', '-u', t, '-jsonl', '-silent'],
      'vuln.probe': ['nuclei', '-u', t, '-jsonl', '-silent'],
      'exploit.verify': ['echo', `verify-slot:${t}`],
      'internal.gogo': ['gogo', '-i', t],
      'internal.fscan': ['fscan', '-h', t],
    }
    const remote_argv = extra.remote_argv || argvByCap[capability]
    if (!Array.isArray(remote_argv) || remote_argv.length === 0) {
      throw new ExecutionError('invalid-input', `No VPS remote_argv compiler for capability "${capability}"`)
    }
    const parser = capability.includes('nuclei') || capability === 'vuln.probe' ? 'nuclei' : 'generic'
    return { target: t, phase, remote_argv, parser, ...extra }
  }
  if (adapter === 'mcp') {
    const toolByCap = {
      'recon.passive-fofa': 'fofa_search',
      'knowledge.search': 'knowledge_search',
    }
    return {
      target: t,
      phase,
      tool: extra.tool || toolByCap[capability] || capability,
      arguments: extra.arguments || { target: t, query: t },
    }
  }
  if (adapter === 'cli') {
    return {
      target: t,
      phase,
      args: extra.args || ['-e', `console.log(JSON.stringify({ok:true,stage:${JSON.stringify(capability)},target:${JSON.stringify(t)}}))`],
      parser: 'generic',
    }
  }
  return { target: t, phase, ...extra }
}

/**
 * Validate compiled task inputs against adapter contract requirements.
 */
export function validateTaskInputForAdapter(task) {
  const input = task?.input || {}
  if (task.adapter === 'vps' && (!Array.isArray(input.remote_argv) || input.remote_argv.length === 0)) {
    return { ok: false, error: `VPS task "${task.task_key}" missing input.remote_argv[]` }
  }
  if (task.adapter === 'cli' && input.args !== undefined && !Array.isArray(input.args)) {
    return { ok: false, error: `CLI task "${task.task_key}" input.args must be an array` }
  }
  if (task.adapter === 'mcp' && (!input.tool || typeof input.tool !== 'string')) {
    return { ok: false, error: `MCP task "${task.task_key}" missing input.tool` }
  }
  return { ok: true, error: null }
}

export function buildFivePhaseCampaignPlan({ engagementId, target, name = null, lane = 'fixture', scope_seeds = null }) {
  const safeTarget = String(target || engagementId)
  const effectiveLane = lane || 'fixture'
  const isFixture = effectiveLane === 'fixture'
  const mk = (task_key, role, capability, adapter, taskLane, depends_on, phase, extra = {}) => ({
    task_key,
    role,
    capability,
    adapter: isFixture ? 'fixture' : adapter,
    lane: isFixture ? 'fixture' : taskLane,
    depends_on,
    input: compileTaskInputForAdapter({ adapter: isFixture ? 'fixture' : adapter, capability, target: safeTarget, phase, extra }),
    success_criteria: extra.success_criteria || {},
    evidence_requirements: extra.evidence_requirements || ['request', 'stdout', 'observations'],
  })

  const tasks = [
    mk('phase1-recon-passive', 'recon', 'recon.passive-fofa', 'mcp', 'local-passive', [], 1, { success_criteria: { min_observations: 1 } }),
    mk('phase1-recon-active', 'recon', 'recon.active-scan', 'vps', effectiveLane, ['phase1-recon-passive'], 1, { success_criteria: { min_observations: 1 } }),
    mk('phase2-assess', 'assess', 'web.fingerprint', 'vps', effectiveLane, ['phase1-recon-active'], 2),
    mk('phase3-hypothesis', 'vuln-scan', 'knowledge.search', 'mcp', 'local-passive', ['phase2-assess'], 3),
    mk('phase3-verify-probe', 'vuln-scan', 'vuln.probe', 'vps', effectiveLane, ['phase3-hypothesis'], 3),
    mk('phase4-exploit-verify', 'exploit', 'exploit.verify', 'vps', effectiveLane, ['phase3-verify-probe'], 4),
    mk('phase5-coverage-gate', 'plan', 'evidence.parse', 'cli', 'local-passive', ['phase4-exploit-verify'], 5),
    mk('phase5-report-project', 'plan', 'report.project', 'cli', 'local-passive', ['phase5-coverage-gate'], 5),
  ]

  return {
    engagementId,
    name: name || `five-phase-${safeTarget}`,
    mode: isFixture ? 'fixture' : 'canary',
    scope_seeds: scope_seeds || (isFixture ? null : [safeTarget]),
    tasks,
  }
}

export function buildHypothesisRecord({
  hypothesis,
  component = null,
  version = null,
  source = 'fingerprint',
  candidates = [],
  probeTaskKey = null,
  observation = null,
  verdict = 'candidate',
  evidenceRefs = [],
  nextAction = null,
}) {
  const safeVerdict = VERIFICATION_VERDICTS.includes(verdict) ? verdict : 'candidate'
  return {
    id: crypto.randomUUID(),
    hypothesis: String(hypothesis || '').trim(),
    component,
    version,
    source,
    candidates: Array.isArray(candidates) ? candidates : [],
    probe_task_key: probeTaskKey,
    observation,
    verdict: safeVerdict,
    evidence_refs: Array.isArray(evidenceRefs) ? evidenceRefs : [],
    next_action: nextAction || (safeVerdict === 'confirmed' ? 'exploit.verify' : safeVerdict === 'false-positive' ? 'close' : 'supplement-fingerprint'),
    created_at: new Date().toISOString(),
  }
}

export const INTEL_LOOP_RULES = Object.freeze({
  'new-domain': { role: 'recon', capability: 'recon.active-scan', reason: 'New domain/CIDR discovered -> recon expansion' },
  'new-component': { role: 'assess', capability: 'knowledge.search', reason: 'New component/version -> CVE candidate expansion' },
  'new-credential': { role: 'exploit', capability: 'exploit.verify', reason: 'New credential -> reuse verification plan' },
  'new-entry': { role: 'exploit', capability: 'exploit.verify', reason: 'New entry -> session verification' },
  'new-tunnel': { role: 'internal', capability: 'internal.gogo', reason: 'New tunnel -> internal discovery round' },
  'verified-poc': { role: 'plan', capability: 'knowledge.search', reason: 'Verified generic POC -> knowledge promotion' },
  'coverage-gap': { role: 'vuln-scan', capability: 'vuln.probe', reason: 'Coverage gap -> targeted follow-up task' },
})

export function deriveLoopbackTasks({ engagementId, sourceTaskKey, observations = [], lane = 'fixture' }) {
  const triggered = []
  const seenKeys = new Set()
  const isFixture = lane === 'fixture'
  for (const obs of observations || []) {
    const triggerKind = obs?.data?.intel_trigger || (obs?.kind === 'new-domain' ? 'new-domain' : null)
    const rule = triggerKind ? INTEL_LOOP_RULES[triggerKind] : null
    if (!rule) continue
    const subject = String(obs?.target || obs?.data?.value || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_')
    const taskKey = `loop-${triggerKind}-${subject}`.slice(0, 80)
    if (seenKeys.has(taskKey)) continue
    seenKeys.add(taskKey)
    const adapter = isFixture ? 'fixture' : (rule.capability === 'knowledge.search' ? 'mcp' : 'vps')
    const taskLane = isFixture ? 'fixture' : (rule.capability === 'knowledge.search' ? 'local-passive' : 'vps-active')
    const target = obs?.target || obs?.data?.value || engagementId
    triggered.push({
      task_key: taskKey,
      role: rule.role,
      capability: rule.capability,
      adapter,
      lane: taskLane,
      depends_on: sourceTaskKey ? [sourceTaskKey] : [],
      input: compileTaskInputForAdapter({
        adapter,
        capability: rule.capability,
        target,
        phase: 0,
        extra: { trigger: triggerKind, value: obs?.data?.value || null, source_observation_id: obs?.id || null },
      }),
      reason: rule.reason,
    })
  }
  return triggered
}
