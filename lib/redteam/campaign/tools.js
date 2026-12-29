/**
 * Preset-plane incremental model tools for Runtime v2 (7 new tools).
 * - Shares `lib/redteam/session-binding.js` with legacy `redteam_*` tools
 * - Uses `getStoreIfExists()` on read-only queries (never creates phantom engagements)
 * - Returns honest `settled`/`truncated` fields from campaign control
 */
import { createRequire } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveSharedEngagement } from '../session-binding.js'

function text(v) {
  return [{ type: 'text', text: String(v ?? '') }]
}

function addCandidate(list, pkg) {
  if (!pkg) return
  const norm = String(pkg).replace(/\\/g, '/')
  if (!list.includes(norm)) list.push(norm)
}

function considerBin(list, bin) {
  if (!bin) return
  let s = String(bin).replace(/\\/g, '/')
  try { s = realpathSync(bin).replace(/\\/g, '/') } catch { /* ignore */ }
  const needle = '/node_modules/@deepseek-ai/dsh/'
  const at = s.lastIndexOf(needle)
  if (at >= 0) addCandidate(list, s.slice(0, at + needle.length - 1) + '/package.json')
  const nm = s.lastIndexOf('/node_modules/')
  if (nm >= 0) addCandidate(list, join(s.slice(0, nm), 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  const dir = dirname(s)
  addCandidate(list, join(dir, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  addCandidate(list, join(dir, '..', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
}

function loadDefineTool() {
  const candidates = []
  try { considerBin(candidates, process.argv[1]) } catch { /* ignore */ }
  const homes = [process.env.DSH_HOME, join(homedir(), '.dsh')].filter(Boolean)
  for (const home of homes) {
    addCandidate(candidates, join(home, 'package.json'))
    for (const profile of ['web', 'desktop', 'default']) {
      addCandidate(candidates, join(home, 'profiles', profile, 'package.json'))
      addCandidate(candidates, join(home, 'profiles', profile, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    }
  }
  addCandidate(candidates, join(process.cwd(), 'package.json'))
  for (const pkg of candidates) {
    try {
      if (!pkg || !existsSync(pkg)) continue
      const mod = createRequire(pkg)('@deepseek-ai/dsh-tools')
      const fn = mod && (mod.defineTool || (mod.default && mod.default.defineTool))
      if (typeof fn === 'function') return fn
    } catch { /* try next */ }
  }
  throw new Error('dsh-purge/redteam/campaign/tools: cannot resolve @deepseek-ai/dsh-tools')
}

export const name = 'dsh-purge-redteam-campaign-tools'
export const inject = ['tools']

function softGet(ctx, key) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try { return ctx.get(key) } catch { /* fall through */ }
  }
  try { return ctx[key] } catch { return undefined }
}

function resolveEngagementId(ctx, args, exec) {
  return resolveSharedEngagement({
    store: softGet(ctx, 'redteam'),
    runtime: softGet(ctx, 'redteamRuntime'),
    memoryBindings: softGet(ctx, '__dshRedteamBindings') || null,
    exec,
    explicit: args?.engagement,
    allowGlobalFallback: true,
  })
}

export function buildCampaignTools(ctx, defineTool) {
  const getRuntime = () => {
    const rt = softGet(ctx, 'redteamRuntime')
    if (!rt) throw new Error('redteamRuntime service unavailable (ensure host plugin registered)')
    return rt
  }

  return [
    defineTool({
      name: 'redteam_campaign_plan',
      description: '将演练计划编译并持久化为 Runtime v2 任务 DAG（写入独立 runtime.db，默认 runtimeMode=off 不影响旧链路）。',
      parameters: {
        engagement: { type: 'string' },
        name: { type: 'string' },
        mode: { type: 'string', enum: ['shadow', 'fixture', 'canary', 'active'] },
        scope_seeds: { type: 'array', description: '授权目标范围种子（域名/IP/CIDR）' },
        tasks: { type: 'array', description: '任务数组：task_key/role/capability/lane/depends_on/input' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
      async execute(args, exec) {
        const engagementId = resolveEngagementId(ctx, args, exec)
        const camp = getRuntime().planCampaign({
          engagementId,
          name: args.name,
          tasks: args.tasks || [],
          mode: args.mode || null,
          scope_seeds: args.scope_seeds || null,
        })
        return JSON.stringify({ ok: true, campaign: camp }, null, 2)
      },
    }),

    defineTool({
      name: 'redteam_campaign_control',
      description: '控制 Runtime v2 Campaign 生命周期：start / pause / resume / cancel。',
      parameters: {
        engagement: { type: 'string' },
        campaign_id: { type: 'string' },
        action: { type: 'string', enum: ['start', 'pause', 'resume', 'cancel'] },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
      async execute(args, exec) {
        const engagementId = resolveEngagementId(ctx, args, exec)
        const sched = getRuntime().schedulerOf(engagementId)
        if (args.action === 'start') {
          const out = await sched.runUntilSettled(args.campaign_id)
          return JSON.stringify({ ok: !out.truncated, ...out }, null, 2)
        }
        if (args.action === 'pause') return JSON.stringify({ ok: true, campaign: sched.pause(args.campaign_id) }, null, 2)
        if (args.action === 'resume') {
          sched.resume(args.campaign_id)
          const out = await sched.runUntilSettled(args.campaign_id)
          return JSON.stringify({ ok: !out.truncated, ...out }, null, 2)
        }
        if (args.action === 'cancel') {
          return JSON.stringify({ ok: true, campaign: await sched.cancel(args.campaign_id) }, null, 2)
        }
        throw new Error(`unknown action: ${args.action}`)
      },
    }),

    defineTool({
      name: 'redteam_campaign_status',
      description: '查看指定 engagement 的 Runtime v2 Campaign 状态、任务 DAG、租约与事件摘要（只读，不创建新目录）。',
      parameters: {
        engagement: { type: 'string' },
        campaign_id: { type: 'string' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
      async execute(args, exec) {
        const engagementId = resolveEngagementId(ctx, args, exec)
        const rt = getRuntime()
        const ro = rt.stores.get(engagementId) || rt.getStoreIfExists(engagementId)
        const owns = ro && !rt.stores.has(engagementId)
        if (!ro) {
          return JSON.stringify({ ok: true, runtime_mode: rt.runtimeMode(), campaigns: [], budget: rt.budgetOf(engagementId) }, null, 2)
        }
        try {
          if (args.campaign_id) {
            return JSON.stringify({
              ok: true,
              runtime_mode: rt.runtimeMode(),
              campaign: ro.getCampaign(args.campaign_id),
              events: ro.listEvents(args.campaign_id, 50),
              budget: rt.budgetOf(engagementId),
            }, null, 2)
          }
          return JSON.stringify({
            ok: true,
            runtime_mode: rt.runtimeMode(),
            campaigns: ro.listCampaigns(),
            budget: rt.budgetOf(engagementId),
          }, null, 2)
        } finally {
          if (owns) ro.close()
        }
      },
    }),

    defineTool({
      name: 'redteam_task_control',
      description: '对单个 Runtime v2 任务执行 retry / cancel / skip 操作。',
      parameters: {
        engagement: { type: 'string' },
        task_id: { type: 'string' },
        action: { type: 'string', enum: ['retry', 'cancel', 'skip'] },
        reason: { type: 'string' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
      async execute(args, exec) {
        const engagementId = resolveEngagementId(ctx, args, exec)
        const sched = getRuntime().schedulerOf(engagementId)
        if (args.action === 'retry') return JSON.stringify({ ok: true, task: sched.retryTask(args.task_id) }, null, 2)
        if (args.action === 'cancel') return JSON.stringify({ ok: true, task: await sched.cancelTask(args.task_id, args.reason) }, null, 2)
        if (args.action === 'skip') return JSON.stringify({ ok: true, task: sched.skipTask(args.task_id, args.reason) }, null, 2)
        throw new Error(`unknown action: ${args.action}`)
      },
    }),

    defineTool({
      name: 'redteam_run_get',
      description: '读取一次 Runtime v2 运行的详情（只读，不创建新目录）。',
      parameters: {
        engagement: { type: 'string' },
        run_id: { type: 'string' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
      async execute(args, exec) {
        const engagementId = resolveEngagementId(ctx, args, exec)
        const rt = getRuntime()
        const ro = rt.stores.get(engagementId) || rt.getStoreIfExists(engagementId)
        const owns = ro && !rt.stores.has(engagementId)
        if (!ro) throw new Error(`run not found: ${args.run_id}`)
        try {
          const run = ro.getRun(args.run_id)
          if (!run) throw new Error(`run not found: ${args.run_id}`)
          return JSON.stringify({ ok: true, run }, null, 2)
        } finally {
          if (owns) ro.close()
        }
      },
    }),

    defineTool({
      name: 'redteam_adapter_list',
      description: '列出已注册的执行适配器、支持通道（lane）、能力与最近健康状态。',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
      async execute() {
        const rt = getRuntime()
        return JSON.stringify({ ok: true, runtime_mode: rt.runtimeMode(), adapters: rt.listAdapters() }, null, 2)
      },
    }),

    defineTool({
      name: 'redteam_adapter_preflight',
      description: '执行适配器预检并持久化健康状态到 adapter_health。',
      parameters: {
        adapter: { type: 'string' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
      async execute(args) {
        const res = await getRuntime().preflightAdapter(args.adapter)
        return JSON.stringify({ ok: Boolean(res?.ok), preflight: res }, null, 2)
      },
    }),
  ]
}

export function apply(ctx) {
  const defineTool = loadDefineTool()
  for (const tool of buildCampaignTools(ctx, defineTool)) {
    ctx.tools.register(tool)
  }
}
