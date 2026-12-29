/**
 * Lane & capability router with strict egress & scope enforcement.
 * Active capabilities AND known active tool/binary names MUST run on `vps-active` (or `fixture` in tests).
 * Explicit `adapterId` selection still enforces capability & lane declarations.
 */
import path from 'node:path'
import { ExecutionError } from './errors.js'
import { assertValidAdapter, LANES } from './contract.js'
import { assertTargetInScope } from '../evidence/scope-ingest.js'

export const ACTIVE_CAPABILITIES = new Set([
  'recon.active-scan',
  'web.fingerprint',
  'web.dir-brute',
  'vuln.nuclei-scan',
  'vuln.probe',
  'exploit.verify',
  'exploit.shell',
  'internal.fscan',
  'internal.gogo',
  'tunnel.setup',
])

export const ACTIVE_BINARY_NAMES = new Set([
  'curl', 'wget', 'nmap', 'masscan', 'rustscan', 'nuclei', 'fscan', 'gogo',
  'ffuf', 'feroxbuster', 'dirsearch', 'gobuster', 'sqlmap', 'hydra', 'httpx',
  'httpx-toolkit', 'pd-httpx', 'naabu', 'katana', 'dnsx', 'nikto', 'wpscan',
  'dalfox', 'netexec', 'crackmapexec', 'smbmap', 'responder', 'impacket-secretsdump',
  'chisel', 'frpc', 'suo5',
])

export const PASSIVE_LOCAL_ALLOWLIST = new Set([
  'recon.passive-fofa',
  'recon.passive-crtsh',
  'recon.passive-dns',
  'evidence.parse',
  'knowledge.search',
  'report.project',
  'fixture.echo',
  'fixture.sleep',
  'fixture.fail',
])

export function isActiveBinaryOrTool(name) {
  if (!name) return false
  const base = path.basename(String(name).trim()).toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/i, '')
  if (ACTIVE_BINARY_NAMES.has(base)) return true
  if (/(?:^|[_-])(nmap|nuclei|fscan|gogo|sqlmap|ffuf|hydra|masscan|curl|wget|active|exploit|brute|scan)(?:$|[_-])/i.test(base)) {
    return true
  }
  return false
}

export function isActiveCapability(capability) {
  const cap = String(capability || '')
  if (PASSIVE_LOCAL_ALLOWLIST.has(cap)) return false
  if (ACTIVE_CAPABILITIES.has(cap)) return true
  return /^(vuln|exploit|internal|tunnel|scan|active)\./i.test(cap) || /\.active/i.test(cap)
}

export function enforceEgressPolicy({ capability, lane, binary = null, tool = null, allowSandboxActive = false }) {
  if (!LANES.includes(lane)) {
    throw new ExecutionError('invalid-input', `Unknown execution lane: ${lane}`)
  }
  if (lane === 'fixture') return true

  const activeReason = isActiveCapability(capability)
    ? `capability "${capability}"`
    : isActiveBinaryOrTool(binary)
      ? `binary "${binary}"`
      : isActiveBinaryOrTool(tool)
        ? `tool "${tool}"`
        : null

  if (activeReason) {
    if (lane === 'vps-active') return true
    if (lane === 'sandbox' && allowSandboxActive) return true
    throw new ExecutionError(
      'egress-violation',
      `Active ${activeReason} is forbidden on lane "${lane}"; route via "vps-active" (or "fixture" in tests).`,
      { retryable: false, details: { capability, lane, binary, tool, required_lane: 'vps-active' } },
    )
  }
  return true
}

export function enforceScopePolicy({ target, scopeSeeds, allowAll = false }) {
  return assertTargetInScope(target, scopeSeeds, allowAll)
}

export class AdapterRouter {
  constructor() {
    this.adapters = new Map()
  }

  register(adapter) {
    const descriptor = assertValidAdapter(adapter)
    this.adapters.set(descriptor.id, { adapter, descriptor })
    return descriptor
  }

  get(id) {
    return this.adapters.get(String(id || ''))?.adapter ?? null
  }

  list() {
    return [...this.adapters.values()].map(({ adapter, descriptor }) => ({
      ...descriptor,
      health: (() => {
        try { return adapter.health() } catch (e) { return { ok: false, error: e.message } }
      })(),
    }))
  }

  resolve({ adapterId, capability, lane, binary = null, tool = null, runtimeMode = 'fixture', allowSandboxActive = false }) {
    enforceEgressPolicy({ capability, lane, binary, tool, allowSandboxActive })

    if (runtimeMode === 'off') {
      throw new ExecutionError('adapter-unavailable', 'Runtime v2 is disabled (runtimeMode=off)')
    }
    if (runtimeMode === 'shadow') {
      throw new ExecutionError('adapter-unavailable', 'Runtime v2 shadow mode does not invoke adapters')
    }
    if (runtimeMode === 'fixture' && lane !== 'fixture') {
      throw new ExecutionError(
        'egress-violation',
        `runtimeMode=fixture only permits lane="fixture", got "${lane}"`,
        { details: { runtimeMode, lane } },
      )
    }

    if (adapterId) {
      const entry = this.adapters.get(adapterId)
      if (!entry) {
        throw new ExecutionError('adapter-unavailable', `Adapter not registered: ${adapterId}`)
      }
      if (!entry.descriptor.lanes.includes(lane)) {
        throw new ExecutionError('adapter-unavailable', `Adapter "${adapterId}" does not support lane "${lane}"`)
      }
      const capMatch = entry.descriptor.capabilities.includes('*') || entry.descriptor.capabilities.includes(capability)
      if (!capMatch) {
        throw new ExecutionError('adapter-unavailable', `Adapter "${adapterId}" does not declare capability "${capability}"`)
      }
      return entry
    }

    for (const entry of this.adapters.values()) {
      const capMatch = entry.descriptor.capabilities.includes('*') || entry.descriptor.capabilities.includes(capability)
      if (capMatch && entry.descriptor.lanes.includes(lane)) return entry
    }

    throw new ExecutionError(
      'adapter-unavailable',
      `No adapter found for capability="${capability}" on lane="${lane}"`,
    )
  }
}
