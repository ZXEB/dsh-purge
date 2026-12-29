/**
 * Scope-guarded surface ingest helper with real IPv4/IPv6 CIDR matching.
 * Conceptually aligned with CyberStrikeAI internal/surfaceingest/surface.go.
 */
import net from 'node:net'
import { domainToASCII } from 'node:url'
import { expandIpv6, ipToInt } from '../ip-utils.js'
import { ExecutionError } from '../execution/errors.js'

function ipv6ToBigInt(ip) {
  const expanded = expandIpv6(ip)
  if (!expanded) return null
  const groups = Array.isArray(expanded) ? expanded : String(expanded).split(':')
  if (groups.length !== 8) return null
  const hex = groups.map((g) => String(g).padStart(4, '0')).join('')
  try { return BigInt('0x' + hex) } catch { return null }
}

export function parseCidr(raw) {
  const text = String(raw || '').trim()
  const slash = text.indexOf('/')
  if (slash <= 0) return null
  const addr = text.slice(0, slash).trim()
  const prefix = Number(text.slice(slash + 1).trim())
  const fam = net.isIP(addr)
  if (fam === 4 && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
    const base = ipToInt(addr) >>> 0
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    return { family: 4, network: (base & mask) >>> 0, mask, prefix, raw: text }
  }
  if (fam === 6 && Number.isInteger(prefix) && prefix >= 0 && prefix <= 128) {
    const base = ipv6ToBigInt(addr)
    if (base === null) return null
    const full = (1n << 128n) - 1n
    const mask = prefix === 0 ? 0n : (full << BigInt(128 - prefix)) & full
    return { family: 6, network: base & mask, mask, prefix, raw: text }
  }
  return null
}

export function cidrContainsIp(cidrObj, ip) {
  const fam = net.isIP(ip)
  if (fam !== cidrObj.family) return false
  if (fam === 4) {
    const n = ipToInt(ip) >>> 0
    return ((n & cidrObj.mask) >>> 0) === cidrObj.network
  }
  if (fam === 6) {
    const n = ipv6ToBigInt(ip)
    return n !== null && (n & cidrObj.mask) === cidrObj.network
  }
  return false
}

export function classifySurfaceHost(raw) {
  let host = String(raw || '').trim()
  if (!host) return { ip: '', domain: '', cidr: null, ok: false }

  const maybeCidr = parseCidr(host)
  if (maybeCidr) return { ip: '', domain: '', cidr: maybeCidr, ok: true }

  if (host.includes('://')) {
    try {
      const u = new URL(host)
      if (!u.hostname || u.username || u.password) return { ip: '', domain: '', cidr: null, ok: false }
      host = u.hostname
    } catch {
      return { ip: '', domain: '', cidr: null, ok: false }
    }
  } else {
    // Strip path/query/hash first
    host = host.split('/')[0].split('?')[0].split('#')[0]
    if (host.startsWith('[')) {
      const close = host.indexOf(']')
      if (close > 1) host = host.slice(1, close)
    } else if (/:\d+$/.test(host) && net.isIP(host) === 0) {
      host = host.replace(/:\d+$/, '')
    }
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  host = host.toLowerCase().replace(/\.$/, '')
  if (!host) return { ip: '', domain: '', cidr: null, ok: false }
  if (net.isIP(host) !== 0) return { ip: host, domain: '', cidr: null, ok: true }

  const ascii = (() => {
    try { return domainToASCII(host) || host } catch { return host }
  })()
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(ascii)) {
    return { ip: '', domain: ascii, cidr: null, ok: true }
  }
  return { ip: '', domain: '', cidr: null, ok: false }
}

export function createSurfaceScope(seeds = [], allowAll = false) {
  const ips = new Set()
  const cidrs = []
  const domains = new Set()
  for (const seed of seeds || []) {
    const vals = typeof seed === 'string'
      ? [seed]
      : [seed?.cidr, seed?.host, seed?.ip, seed?.domain].filter(Boolean)
    for (const v of vals) {
      const c = classifySurfaceHost(v)
      if (!c.ok) continue
      if (c.cidr) cidrs.push(c.cidr)
      else if (c.ip) ips.add(c.ip)
      else if (c.domain) domains.add(c.domain)
    }
  }
  const domainList = [...domains]
  return {
    allowAll: Boolean(allowAll),
    ips: [...ips],
    cidrs: cidrs.map((x) => x.raw),
    domains: domainList,
    allows(raw) {
      const c = classifySurfaceHost(raw)
      if (!c.ok) return { ...c, allowed: false }
      if (allowAll) return { ...c, allowed: true }
      if (c.cidr) {
        const match = cidrs.some((sc) => sc.family === c.cidr.family && sc.prefix <= c.cidr.prefix && cidrContainsIp(sc, c.cidr.raw.split('/')[0]))
        return { ...c, allowed: match }
      }
      if (c.ip) {
        const allowed = ips.has(c.ip) || cidrs.some((sc) => cidrContainsIp(sc, c.ip))
        return { ...c, allowed }
      }
      const allowed = domainList.some((root) => c.domain === root || c.domain.endsWith(`.${root}`))
      return { ...c, allowed }
    },
  }
}

export function filterInScopeHosts(candidates = [], seeds = [], allowAll = false) {
  const scope = createSurfaceScope(seeds, allowAll)
  const accepted = []
  const rejected = []
  for (const raw of candidates) {
    const check = scope.allows(raw)
    if (check.allowed) accepted.push({ raw, ip: check.ip, domain: check.domain })
    else rejected.push({ raw, reason: check.ok ? 'out-of-scope' : 'invalid-host' })
  }
  return { accepted, rejected }
}

export function assertTargetInScope(target, scopeSeeds, allowAll = false) {
  if (allowAll || !Array.isArray(scopeSeeds) || scopeSeeds.length === 0) return true
  if (!target) return true
  const scope = createSurfaceScope(scopeSeeds, false)
  const check = scope.allows(target)
  if (!check.allowed) {
    throw new ExecutionError(
      'scope-violation',
      `Target "${target}" is outside configured engagement scope`,
      { retryable: false, details: { target, reason: check.ok ? 'out-of-scope' : 'invalid-host' } },
    )
  }
  return true
}

export function filterObservationsByScope(observations = [], scopeSeeds = null, allowAll = false) {
  if (allowAll || !Array.isArray(scopeSeeds) || scopeSeeds.length === 0) {
    return { accepted: observations, rejected: [] }
  }
  const scope = createSurfaceScope(scopeSeeds, false)
  const accepted = []
  const rejected = []
  for (const obs of observations) {
    if (!obs?.target) {
      accepted.push(obs)
      continue
    }
    const check = scope.allows(obs.target)
    if (check.allowed) accepted.push(obs)
    else rejected.push({ observation_id: obs.id || null, target: obs.target, reason: check.ok ? 'out-of-scope' : 'invalid-host' })
  }
  return { accepted, rejected }
}
