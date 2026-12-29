/**
 * MCP tool adapter with enforced trust baseline verification:
 * - Deterministic code-point sorting matching Go `internal/mcp/external_trust.go` (`<`)
 * - Blocks `drifted` (and `unreviewed` unless `allowUnreviewed: true`) right inside `invoke()`
 * - Checks actual `input.tool` against egress policy & optional tool allowlist
 * - Does NOT falsely claim `vps-active` lane when running locally
 * - Recursively redacts args in `command.display`
 * - Optional real stdio JSON-RPC transport factory (`createStdioMcpTransport`)
 */
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { buildErrorResult, canonicalJson, compareCodePoints, makeObservation, validateToolResult } from '../contract.js'
import { ExecutionError, buildMinimalEnv, redactText, redactValue } from '../errors.js'
import { enforceEgressPolicy } from '../router.js'

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str ?? ''), 'utf8').digest('hex')
}

export function fingerprintMcpTool(tool) {
  const name = String(tool?.name || '').trim()
  const description = String(tool?.description || '').trim()
  const description_sha256 = sha256Hex(description)
  const schema_sha256 = sha256Hex(canonicalJson(tool?.inputSchema ?? {}))
  const combined_sha256 = sha256Hex(`${name}\0${description_sha256}\0${schema_sha256}`)
  return { name, description, description_sha256, schema_sha256, combined_sha256 }
}

export function catalogFingerprint(tools = []) {
  // Code-point order (`<`), matching Go sort.Slice(i.Name < j.Name) — NOT localeCompare!
  const items = tools.map(fingerprintMcpTool).sort((a, b) => compareCodePoints(a.name, b.name))
  const body = items.map((i) => `${i.name}=${i.combined_sha256}\n`).join('')
  return { catalog_sha256: sha256Hex(body), tools: items }
}

export function diffToolCatalog({ serverName, approvedCatalogSha256 = '', approvedTools = [], currentTools = [] }) {
  const { catalog_sha256: current_catalog_sha256, tools } = catalogFingerprint(currentTools)
  const diff = {
    server_name: serverName,
    status: 'trusted',
    current_catalog_sha256,
    approved_catalog_sha256: approvedCatalogSha256,
    tool_count: tools.length,
    added: [],
    removed: [],
    modified: [],
    tools,
  }
  if (!String(approvedCatalogSha256 || '').trim()) {
    diff.status = 'unreviewed'
    diff.added = tools
    return diff
  }
  const approvedMap = new Map(approvedTools.map((a) => [a.name, a]))
  const currentMap = new Map(tools.map((c) => [c.name, c]))
  for (const c of tools) {
    const old = approvedMap.get(c.name)
    if (!old) {
      diff.added.push(c)
    } else if (old.combined_sha256 !== c.combined_sha256) {
      diff.modified.push({
        name: c.name,
        description_changed: old.description_sha256 !== c.description_sha256,
        schema_changed: old.schema_sha256 !== c.schema_sha256,
        old_sha256: old.combined_sha256,
        new_sha256: c.combined_sha256,
      })
    }
  }
  for (const a of approvedTools) {
    if (!currentMap.has(a.name)) diff.removed.push(a)
  }
  diff.added.sort((a, b) => compareCodePoints(a.name, b.name))
  diff.removed.sort((a, b) => compareCodePoints(a.name, b.name))
  diff.modified.sort((a, b) => compareCodePoints(a.name, b.name))
  if (diff.added.length > 0 || diff.removed.length > 0 || diff.modified.length > 0 || current_catalog_sha256 !== approvedCatalogSha256) {
    diff.status = 'drifted'
  }
  return diff
}

/**
 * Minimal zero-dependency stdio JSON-RPC MCP client transport (line-delimited JSON-RPC 2.0).
 * Only spawns when listTools/callTool is explicitly invoked.
 */
export function createStdioMcpTransport({ command, args = [], envRefs = [], cwd = undefined }) {
  let seq = 0
  async function rpc(method, params, { signal } = {}) {
    const id = ++seq
    return new Promise((resolve, reject) => {
      const child = spawn(command, args.map(String), {
        cwd,
        env: buildMinimalEnv(envRefs, process.env),
        shell: false,
        windowsHide: true,
      })
      let buf = ''
      let done = false
      const cleanup = () => {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
      }
      const onAbort = () => {
        if (done) return
        done = true
        cleanup()
        reject(signal?.reason || new ExecutionError('cancelled', 'MCP stdio request cancelled'))
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      child.on('error', (err) => {
        if (done) return
        done = true
        reject(new ExecutionError('adapter-unavailable', err.message, { cause: err }))
      })
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const nl = buf.indexOf('\n')
        if (nl < 0) return
        const line = buf.slice(0, nl).trim()
        if (!line) return
        try {
          const msg = JSON.parse(line)
          if (msg.id === id && !done) {
            done = true
            if (signal) signal.removeEventListener('abort', onAbort)
            cleanup()
            if (msg.error) reject(new ExecutionError('execution-failed', msg.error.message || 'MCP RPC error'))
            else resolve(msg.result)
          }
        } catch { /* wait for complete line */ }
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-purge', version: '1.1.85' } } }) + '\n')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n')
    })
  }
  return {
    async listTools(opts) {
      const res = await rpc('tools/list', {}, opts)
      return Array.isArray(res?.tools) ? res.tools : []
    },
    async callTool(name, argsObj, opts) {
      return rpc('tools/call', { name, arguments: argsObj || {} }, opts)
    },
  }
}

export class McpAdapter {
  constructor(options = {}) {
    this.id = 'mcp'
    this.version = options.version || '1.1.0'
    this.transport = options.transport || null
    this.approvedBaseline = options.approvedBaseline || null
    this.allowUnreviewed = Boolean(options.allowUnreviewed)
    this.toolAllowlist = Array.isArray(options.toolAllowlist) ? new Set(options.toolAllowlist) : null
    this.remoteVpsBacked = Boolean(options.remoteVpsBacked)
    this.inFlight = new Map()
    this.lastHealth = { ok: false, checked_at: null, reason: this.transport ? 'not-preflighted' : 'no-transport-configured' }
  }

  describe() {
    return {
      id: this.id,
      version: this.version,
      capabilities: ['mcp.call', 'recon.passive-fofa', 'knowledge.search'],
      platforms: ['win32', 'linux', 'darwin'],
      // Only claim vps-active when transport actually tunnels through VPS.
      lanes: this.remoteVpsBacked ? ['local-passive', 'sandbox', 'vps-active'] : ['local-passive', 'sandbox'],
      description: 'MCP tool bridge with enforced code-point catalog trust verification',
    }
  }

  async _evaluateTrust() {
    if (!this.transport || typeof this.transport.listTools !== 'function') {
      return { ok: false, reason: 'no-transport-configured', trust: null }
    }
    const tools = await this.transport.listTools()
    const trust = this.approvedBaseline
      ? diffToolCatalog({
          serverName: this.approvedBaseline.serverName || 'mcp',
          approvedCatalogSha256: this.approvedBaseline.catalog_sha256,
          approvedTools: this.approvedBaseline.tools || [],
          currentTools: tools,
        })
      : { status: 'unreviewed', tool_count: tools.length, current_catalog_sha256: catalogFingerprint(tools).catalog_sha256 }

    if (trust.status === 'drifted') return { ok: false, reason: 'catalog-drifted', trust }
    if (trust.status === 'unreviewed' && !this.allowUnreviewed) return { ok: false, reason: 'catalog-unreviewed', trust }
    return { ok: true, reason: null, trust }
  }

  async preflight() {
    const res = await this._evaluateTrust()
    this.lastHealth = { ok: res.ok, checked_at: new Date().toISOString(), reason: res.reason }
    return { ok: res.ok, adapter: this.id, version: this.version, error: res.reason, trust: res.trust }
  }

  health() {
    return { ...this.lastHealth }
  }

  parse(rawResult) {
    const content = rawResult?.response?.content ?? []
    const observations = []
    for (const item of Array.isArray(content) ? content : []) {
      if (item && typeof item.text === 'string') {
        const clean = redactText(item.text)
        observations.push(makeObservation({
          kind: 'mcp-output',
          title: clean.slice(0, 120),
          severity: 'info',
          confidence: 0.7,
          parser: `mcp@${this.version}`,
          data: { text: clean },
        }))
      }
    }
    return { ok: true, parser: `mcp@${this.version}`, observations, warnings: [] }
  }

  async cancel(runId) {
    const ctrl = this.inFlight.get(String(runId))
    if (!ctrl) return { ok: false, reason: 'not-running' }
    ctrl.abort(new ExecutionError('cancelled', `MCP run ${runId} cancelled`))
    return { ok: true, run_id: String(runId) }
  }

  async invoke(request) {
    const startedMs = Date.now()
    const startedAt = new Date(startedMs).toISOString()
    const toolName = String(request.input?.tool || request.capability)

    try {
      enforceEgressPolicy({ capability: request.capability, lane: request.execution.lane, tool: toolName })
    } catch (err) {
      return buildErrorResult(request, err, { started_at: startedAt })
    }

    if (this.toolAllowlist && !this.toolAllowlist.has(toolName)) {
      return buildErrorResult(request, new ExecutionError('egress-violation', `MCP tool "${toolName}" is not in allowlist`), { started_at: startedAt })
    }
    if (!this.transport || typeof this.transport.callTool !== 'function') {
      return buildErrorResult(request, new ExecutionError('adapter-unavailable', 'MCP transport is not configured'), { started_at: startedAt })
    }

    // Enforce catalog trust right before invocation.
    if (typeof this.transport.listTools === 'function') {
      const trustCheck = await this._evaluateTrust()
      if (!trustCheck.ok) {
        return buildErrorResult(request, new ExecutionError(
          'adapter-unavailable',
          `MCP invocation blocked by trust check: ${trustCheck.reason}`,
          { details: { trust_status: trustCheck.trust?.status || null } },
        ), { started_at: startedAt })
      }
    }

    const args = request.input?.arguments && typeof request.input.arguments === 'object' ? request.input.arguments : {}
    const display = `mcp:${toolName} ${canonicalJson(redactValue(args))}`
    const controller = new AbortController()
    this.inFlight.set(request.run_id, controller)

    let abortListener = null
    if (request.signal) {
      if (request.signal.aborted) {
        this.inFlight.delete(request.run_id)
        return buildErrorResult(request, new ExecutionError('cancelled', 'Aborted before MCP call'), { started_at: startedAt, command: { display, exit_code: null } })
      }
      abortListener = () => controller.abort(request.signal.reason || new ExecutionError('cancelled', 'Cancelled'))
      request.signal.addEventListener('abort', abortListener, { once: true })
    }

    const timeoutMs = request.execution?.timeout_ms || 60_000
    let timer
    try {
      const response = await Promise.race([
        this.transport.callTool(toolName, args, { signal: controller.signal }),
        new Promise((_res, reject) => {
          timer = setTimeout(() => {
            controller.abort(new ExecutionError('timeout', `MCP exceeded timeout_ms=${timeoutMs}`, { retryable: true }))
            reject(new ExecutionError('timeout', `MCP exceeded timeout_ms=${timeoutMs}`, { retryable: true }))
          }, timeoutMs)
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
        }),
      ])
      const rawJson = JSON.stringify(response ?? {})
      const parsed = this.parse({ response })
      const ok = !response?.isError
      const res = validateToolResult({
        ok,
        status: ok ? 'succeeded' : 'failed',
        run_id: request.run_id,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        command: { display, exit_code: ok ? 0 : 1 },
        observations: parsed.observations,
        metrics: { duration_ms: Date.now() - startedMs, stdout_bytes: Buffer.byteLength(rawJson), stderr_bytes: 0, parsed_items: parsed.observations.length },
        error: ok ? null : { code: 'execution-failed', message: redactText(response?.content?.[0]?.text || 'MCP tool returned isError=true'), retryable: false },
        adapter_version: this.version,
      })
      Object.defineProperty(res, '_raw', { enumerable: false, value: { stdout: Buffer.from(rawJson, 'utf8'), stderr: Buffer.alloc(0), commandDisplay: display } })
      return res
    } catch (err) {
      return buildErrorResult(request, err, { started_at: startedAt, command: { display, exit_code: null } })
    } finally {
      if (timer) clearTimeout(timer)
      if (request.signal && abortListener) {
        try { request.signal.removeEventListener('abort', abortListener) } catch { /* ignore */ }
      }
      this.inFlight.delete(request.run_id)
    }
  }
}
