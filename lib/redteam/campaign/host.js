/**
 * Runtime v2 Host-plane Cordis plugin (`ctx.redteamRuntime`).
 * - Reads VPS/CLI/MCP configuration from `platform-config` + `env` + plugin `config`
 * - Runs `discoverAndRecoverAll()` on startup so interrupted campaigns recover automatically
 * - Shuts down in-flight runs cleanly on plugin dispose
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RuntimeService } from './service.js'
import { CliAdapter } from '../execution/adapters/cli.js'
import { McpAdapter, createStdioMcpTransport } from '../execution/adapters/mcp.js'
import { VpsAdapter } from '../execution/adapters/vps.js'
import { parseVpsEndpoint } from '../execution/adapters/vps-endpoint.js'
import { loadPlatformConfig } from '../platform-config.js'

export const name = 'redteam-runtime'
export const inject = []

function resolveRoot(config) {
  if (config && typeof config.root === 'string' && config.root.length > 0) return config.root
  if (process.env.REDTEAM_HOME) return process.env.REDTEAM_HOME
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'redteam')
}

export function buildHostAdaptersFromConfig(root, config = {}, env = process.env) {
  let platformEnv = {}
  let platformTools = {}
  try {
    const cfg = loadPlatformConfig(root)
    platformEnv = cfg.env || {}
    platformTools = cfg.tools || {}
  } catch { /* fallback to env only */ }

  const rawVpsHost = config.vps?.host || env.REDTEAM_VPS_HOST || platformEnv.REDTEAM_VPS_HOST || null
  const explicitUser = config.vps?.user || env.REDTEAM_VPS_USER || platformEnv.REDTEAM_VPS_USER || null
  const explicitPort = config.vps?.port || env.REDTEAM_VPS_PORT || 22
  const endpoint = parseVpsEndpoint(rawVpsHost, explicitUser || 'root', explicitPort)
  const vpsHost = endpoint.host
  const vpsUser = explicitUser || endpoint.user
  const vpsPort = Number(endpoint.port) || 22
  const vpsKey = config.vps?.identityFile || env.REDTEAM_VPS_KEY || platformEnv.REDTEAM_VPS_KEY || null
  const allowRealVps = Boolean(config.vps?.allowRealExec || env.REDTEAM_VPS_ENABLED === '1')

  const cliCommands = {
    'evidence.parse': { binary: process.execPath, defaultArgs: [], parser: 'generic', lane: 'local-passive' },
    'report.project': { binary: process.execPath, defaultArgs: [], parser: 'generic', lane: 'local-passive' },
    ...(config.cliCommands || {}),
  }
  if (platformTools.subfinder) {
    cliCommands['recon.passive-dns'] = { binary: platformTools.subfinder, defaultArgs: [], parser: 'generic', lane: 'local-passive' }
  }

  let mcpTransport = config.mcp?.transport || null
  if (!mcpTransport && config.mcp?.command) {
    mcpTransport = createStdioMcpTransport({
      command: config.mcp.command,
      args: config.mcp.args || [],
      envRefs: config.mcp.envRefs || [],
      cwd: config.mcp.cwd,
    })
  }

  return {
    cli: new CliAdapter({ commands: cliCommands, env }),
    mcp: new McpAdapter({
      transport: mcpTransport,
      approvedBaseline: config.mcp?.approvedBaseline || null,
      allowUnreviewed: Boolean(config.mcp?.allowUnreviewed),
      toolAllowlist: config.mcp?.toolAllowlist || null,
      remoteVpsBacked: Boolean(config.mcp?.remoteVpsBacked),
    }),
    vps: new VpsAdapter({
      host: vpsHost,
      user: vpsUser,
      port: vpsPort,
      identityFile: vpsKey,
      allowRealExec: allowRealVps,
      runner: config.vps?.runner || undefined,
    }),
  }
}

export function apply(ctx, config = {}) {
  const root = resolveRoot(config)
  const runtime = new RuntimeService(root, { env: process.env })
  const adapters = buildHostAdaptersFromConfig(root, config, process.env)
  runtime.router.register(adapters.cli)
  runtime.router.register(adapters.mcp)
  runtime.router.register(adapters.vps)

  // Discover and recover any interrupted campaigns from disk on startup.
  runtime.discoverAndRecoverAll({ forceAllActive: true })

  ctx.effect(() => () => { runtime.close().catch(() => {}) })
  ctx.provide('redteamRuntime', runtime)
}

export { RuntimeService }
