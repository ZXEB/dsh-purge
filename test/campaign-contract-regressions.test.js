/**
 * Dedicated regression suite covering Review Report #1-#20 (offline, relative paths only).
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { RuntimeService } from '../lib/redteam/campaign/service.js'
import { buildCampaignTools } from '../lib/redteam/campaign/tools.js'
import { buildHostAdaptersFromConfig } from '../lib/redteam/campaign/host.js'
import { buildFivePhaseCampaignPlan, validateTaskInputForAdapter } from '../lib/redteam/campaign/templates.js'
import { readPresetDefinition } from '../lib/redteam/preset-composition.js'
import { CliAdapter } from '../lib/redteam/execution/adapters/cli.js'
import { McpAdapter, catalogFingerprint } from '../lib/redteam/execution/adapters/mcp.js'
import { FixtureAdapter } from '../lib/redteam/execution/adapters/fixture.js'
import { AdapterRouter } from '../lib/redteam/execution/router.js'
import { buildToolRequest } from '../lib/redteam/execution/contract.js'
import { buildMinimalEnv, redactCommandDisplay, redactText, redactValue } from '../lib/redteam/execution/errors.js'
import { normalizeOutput } from '../lib/redteam/evidence/normalizer.js'
import { createSurfaceScope } from '../lib/redteam/evidence/scope-ingest.js'
import { saveRuntimeMode } from '../lib/redteam/settings.js'
import { handleRuntimeOp } from '../lib/redteam/ui.js'
import { readRuntimeProvenance, renderProvenanceMarkdown } from '../lib/redteam/report-provenance.js'
import { recordSessionBinding, resolveSharedEngagement } from '../lib/redteam/session-binding.js'
import { RedteamStore } from '../lib/redteam/store-core.js'
import { parseVpsEndpoint } from '../lib/redteam/execution/adapters/vps-endpoint.js'
import { VpsAdapter } from '../lib/redteam/execution/adapters/vps.js'
import { ensureCampaignToolsRow } from '../lib/redteam/index.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function mkTemp(t, prefix = 'dsh-rev-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return { dir, rm: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('R1 (#1): shared session binding prevents campaign tool cross-engagement write', async (t) => {
  const { dir, rm } = mkTemp(t)
  const svc = new RuntimeService(dir)
  t.after(async () => { await svc.close(); rm() })
  saveRuntimeMode(dir, 'fixture')
  const memoryBindings = new Map()
  const fakeStore = {
    activeEngagementId: () => 'target-a',
    listEngagements: () => [{ id: 'target-a' }, { id: 'target-b' }],
  }
  const execA = { agent: { session: { id: 'sess-A' } } }
  const execB = { agent: { session: { id: 'sess-B' } } }
  recordSessionBinding({ exec: execA, engagementId: 'target-a', memoryBindings, runtime: svc })
  recordSessionBinding({ exec: execB, engagementId: 'target-b', memoryBindings, runtime: svc })

  // Session B calling campaign tool without explicit engagement MUST resolve to target-b
  const tools = buildCampaignTools({ redteam: fakeStore, redteamRuntime: svc, __dshRedteamBindings: memoryBindings }, (d) => d)
  const planTool = tools.find((x) => x.name === 'redteam_campaign_plan')
  const out = JSON.parse(await planTool.execute({ name: 'b-camp', tasks: [{ task_key: 't1', capability: 'fixture.echo', lane: 'fixture' }] }, execB))
  assert.equal(out.campaign.engagement_id, 'target-b')
  assert.equal(svc.getBinding('sess-B').engagement_id, 'target-b')

  // Unbound session C MUST NOT silently inherit global target-a claimed by session A
  const execC = { agent: { session: { id: 'sess-C' } } }
  assert.throws(() => resolveSharedEngagement({ store: fakeStore, runtime: svc, memoryBindings, exec: execC }))
})

test('R2 (#2): redteam preset composition mounts redteam-campaign-tools cleanly', () => {
  const presetDir = path.join(REPO_ROOT, 'presets', 'redteam')
  const def = readPresetDefinition('redteam', presetDir)
  assert.ok(def.plugins.some((p) => p.id === 'redteam-tools' && p.name === 'dsh-purge/redteam/tools'))
  assert.ok(def.plugins.some((p) => p.id === 'redteam-campaign-tools' && p.name === 'dsh-purge/redteam/campaign-tools'))
})

test('R3 (#3,#4): Host config builds adapters cleanly and 5-phase non-fixture plan passes strict schema', async (t) => {
  const { dir, rm } = mkTemp(t)
  t.after(rm)
  const disabled = buildHostAdaptersFromConfig(dir, { vps: { host: '10.0.0.1' } }, {})
  assert.equal((await disabled.vps.preflight()).error, 'real-exec-disabled')
  const enabled = buildHostAdaptersFromConfig(dir, { vps: { host: '10.0.0.1', allowRealExec: true } }, {})
  assert.equal((await enabled.vps.preflight()).ok, true)

  const plan = buildFivePhaseCampaignPlan({ engagementId: 'eng-x', target: 'example.test', lane: 'vps-active' })
  for (const task of plan.tasks) assert.equal(validateTaskInputForAdapter(task).ok, true)
})

test('R4 (#5): egress policy blocks passive capability + curl binary, active MCP tool, explicit adapter mismatch, and local MCP vps-active', async () => {
  const router = new AdapterRouter()
  const cli = new CliAdapter({ commands: { 'evidence.parse': { binary: process.execPath, lane: 'local-passive' } } })
  const mcp = new McpAdapter({ transport: { listTools: async () => [], callTool: async () => ({ content: [] }) }, allowUnreviewed: true })
  router.register(cli)
  router.register(mcp)

  // curl override on evidence.parse blocked
  assert.throws(() => router.resolve({ adapterId: 'cli', capability: 'evidence.parse', lane: 'local-passive', binary: 'curl', runtimeMode: 'canary' }), (e) => e.code === 'egress-violation')
  const cliRes = await cli.invoke(buildToolRequest({ engagement_id: 'e1', adapter: 'cli', capability: 'evidence.parse', execution: { lane: 'local-passive' }, input: { binary: 'curl', args: ['https://target.invalid'] } }))
  assert.equal(cliRes.error.code, 'egress-violation')

  // active MCP tool blocked on local-passive
  const mcpRes = await mcp.invoke(buildToolRequest({ engagement_id: 'e1', adapter: 'mcp', capability: 'recon.passive-fofa', execution: { lane: 'local-passive' }, input: { tool: 'nmap_scan' } }))
  assert.equal(mcpRes.error.code, 'egress-violation')

  // MCP does not claim vps-active without remoteVpsBacked
  assert.equal(mcp.describe().lanes.includes('vps-active'), false)

  // explicit adapterId still checks capability declaration
  assert.throws(() => router.resolve({ adapterId: 'cli', capability: 'unknown.cap', lane: 'local-passive', runtimeMode: 'canary' }), (e) => e.code === 'adapter-unavailable')
})

test('R5 (#6): cancelling in-flight run calls adapter.cancel() and late success does NOT overwrite cancelled', async (t) => {
  const { dir, rm } = mkTemp(t)
  let cancelCalls = 0
  let finishLate
  const lateGate = new Promise((r) => { finishLate = r })
  const slowAdapter = {
    describe: () => ({ id: 'slow', version: '1.0.0', capabilities: ['fixture.echo'], platforms: ['win32', 'linux'], lanes: ['fixture'] }),
    preflight: async () => ({ ok: true }),
    health: () => ({ ok: true }),
    parse: () => ({ ok: true, observations: [] }),
    cancel: async () => { cancelCalls += 1; return { ok: true } },
    invoke: async (req) => {
      await lateGate
      return { ok: true, status: 'succeeded', run_id: req.run_id, started_at: new Date().toISOString(), finished_at: new Date().toISOString(), command: { display: 'slow', exit_code: 0 }, observations: [], metrics: { duration_ms: 10 }, error: null, adapter_version: '1.0.0' }
    },
  }
  const router = new AdapterRouter()
  router.register(slowAdapter)
  const svc = new RuntimeService(dir, { router, skipDefaultFixture: true })
  t.after(async () => { await svc.close(); rm() })
  saveRuntimeMode(dir, 'fixture')

  const camp = svc.planCampaign({ engagementId: 'eng-c', name: 'cancel', tasks: [{ task_key: 's1', adapter: 'slow', capability: 'fixture.echo', lane: 'fixture' }] })
  const sched = svc.schedulerOf('eng-c')
  sched.start(camp.id)
  const stepPromise = sched.step(camp.id)
  await new Promise((r) => setTimeout(r, 30))
  await sched.cancelTask(camp.tasks[0].id)
  assert.equal(cancelCalls, 1)
  finishLate()
  await stepPromise

  assert.equal(svc.storeOf('eng-c').getTask(camp.tasks[0].id).status, 'cancelled')
  assert.ok(svc.storeOf('eng-c').listEvents(camp.id).some((e) => e.type === 'run.late_ignored'))
})

test('R6 (#7,#8): discoverAndRecoverAll recovers same campaign.id; shadow under global canary executes zero calls', async (t) => {
  const { dir, rm } = mkTemp(t)
  const fixture = new FixtureAdapter()
  const router = new AdapterRouter()
  router.register(fixture)
  const svc1 = new RuntimeService(dir, { router, skipDefaultFixture: true })
  saveRuntimeMode(dir, 'canary')

  // campaign.mode=shadow under global canary MUST NOT call adapter and finishes as simulated
  const shCamp = svc1.planCampaign({ engagementId: 'eng-r', name: 'sh', mode: 'shadow', tasks: [{ task_key: 'x1', capability: 'fixture.echo', lane: 'fixture' }] })
  const shOut = await svc1.schedulerOf('eng-r').runUntilSettled(shCamp.id)
  assert.equal(fixture.callCount, 0)
  assert.equal(shOut.campaign.status, 'simulated')

  // Simulate interrupted same campaign.id with 1 leased-only task and 1 ready task
  saveRuntimeMode(dir, 'fixture')
  const camp = svc1.planCampaign({
    engagementId: 'eng-r',
    name: 'interrupted',
    mode: 'fixture',
    tasks: [
      { task_key: 'a', capability: 'fixture.echo', lane: 'fixture' },
      { task_key: 'b', capability: 'fixture.echo', lane: 'fixture', depends_on: ['a'] },
    ],
  })
  svc1.storeOf('eng-r').setCampaignStatus(camp.id, 'running', 'campaign.started')
  svc1.storeOf('eng-r').acquireLease({ campaignId: camp.id, taskId: camp.tasks[0].id, limit: 3, ttlMs: 10, now: new Date(Date.now() - 5000) })
  svc1.closeSync()

  // Restart: discoverAndRecoverAll finds eng-r on disk without prior storeOf call
  const svc2 = new RuntimeService(dir, { router, skipDefaultFixture: true })
  t.after(async () => { await svc2.close(); rm() })
  const rec = svc2.discoverAndRecoverAll({ forceAllActive: true })
  assert.ok(rec['eng-r'].expired_leases.length === 1)
  // Resume after retrying stale task finishes the SAME campaign.id
  svc2.schedulerOf('eng-r').retryTask(camp.tasks[0].id)
  const resumed = await svc2.schedulerOf('eng-r').runUntilSettled(camp.id)
  assert.equal(resumed.campaign.status, 'succeeded')

  // Under global off, resume rejects WITHOUT flipping status to running
  saveRuntimeMode(dir, 'off')
  svc2.schedulerOf('eng-r').pause(shCamp.id)
  assert.throws(() => svc2.schedulerOf('eng-r').resume(shCamp.id), /disabled/)
  assert.equal(svc2.storeOf('eng-r').getCampaign(shCamp.id).status, 'paused')
})

test('R7 (#9): concurrent wave with identical idempotency_key invokes adapter exactly ONCE', async (t) => {
  const { dir, rm } = mkTemp(t)
  const fixture = new FixtureAdapter()
  const router = new AdapterRouter()
  router.register(fixture)
  const svc = new RuntimeService(dir, { router, skipDefaultFixture: true })
  t.after(async () => { await svc.close(); rm() })
  saveRuntimeMode(dir, 'fixture')

  const camp = svc.planCampaign({
    engagementId: 'eng-idem',
    name: 'concurrent-dup',
    tasks: [
      { task_key: 'dup1', capability: 'fixture.echo', lane: 'fixture', input: { target: 'same.test', delay_ms: 40 } },
      { task_key: 'dup2', capability: 'fixture.echo', lane: 'fixture', input: { target: 'same.test', delay_ms: 40 } },
    ],
  })
  svc.schedulerOf('eng-idem').start(camp.id)
  await svc.schedulerOf('eng-idem').step(camp.id)
  assert.equal(fixture.callCount, 1)
})

test('R8 (#10,#11,#12,#13): full raw SHA-256 on small preview, MCP drift block & Go sort, strict Nuclei mixed parse, JSON redaction, minimal env', async (t) => {
  const { dir, rm } = mkTemp(t)
  const cli = new CliAdapter({
    commands: { 'evidence.parse': { binary: process.execPath, lane: 'local-passive' } },
    env: { ...process.env, UNRELATED_HOST_SECRET: 'should-not-leak', ALLOWED_REF: 'ok-val' },
  })
  const svc = new RuntimeService(dir)
  svc.router.register(cli)
  t.after(async () => { await svc.close(); rm() })
  saveRuntimeMode(dir, 'canary')

  const payload = 'X'.repeat(5000)
  const expectedSha = crypto.createHash('sha256').update(payload + '\n').digest('hex')
  const camp = svc.planCampaign({
    engagementId: 'eng-raw',
    name: 'raw-sha',
    mode: 'canary',
    tasks: [{
      task_key: 'big',
      adapter: 'cli',
      capability: 'evidence.parse',
      lane: 'local-passive',
      max_output_bytes: 100,
      input: {
        args: ['-e', 'console.log("X".repeat(5000))'],
        env_refs: ['ALLOWED_REF'],
      },
    }],
  })
  await svc.schedulerOf('eng-raw').runUntilSettled(camp.id)
  const run = svc.storeOf('eng-raw').listRuns(camp.id)[0]
  assert.equal(run.stdout_ref, `artifacts/${expectedSha}`)
  assert.equal(run.metrics.stdout_bytes, 5001)
  assert.equal(run.metrics.preview_truncated, true)

  // Minimal env allowlist
  const childEnv = buildMinimalEnv(['ALLOWED_REF'], { PATH: '/bin', UNRELATED_HOST_SECRET: 'nope', ALLOWED_REF: 'yes' })
  assert.equal(childEnv.UNRELATED_HOST_SECRET, undefined)
  assert.equal(childEnv.ALLOWED_REF, 'yes')

  // JSON & flag redaction
  assert.equal(redactText('{"token":"abcdefghijklmnop123"}').includes('abcdefghijklmnop123'), false)
  assert.equal(redactValue({ nested: { api_key: 'secret123456' } }).nested.api_key, '[REDACTED]')
  assert.equal(redactCommandDisplay('curl', ['-H', 'Authorization: Bearer mytoken123456']).includes('mytoken123456'), false)

  // MCP code-point sort matches Go (`'Z' < 'a'`), drift & unreviewed blocked in invoke()
  const fpOrder = catalogFingerprint(['a', 'Z', 'ab', 'a_b'].map((name) => ({ name, description: '', inputSchema: {} })))
  assert.equal(fpOrder.tools[0].name, 'Z')
  let called = 0
  const driftedMcp = new McpAdapter({
    approvedBaseline: { serverName: 's', catalog_sha256: 'bad', tools: [] },
    transport: { listTools: async () => [{ name: 'fofa_search', description: 'x' }], callTool: async () => { called += 1; return { content: [] } } },
  })
  const blocked = await driftedMcp.invoke(buildToolRequest({ engagement_id: 'e', adapter: 'mcp', capability: 'recon.passive-fofa', execution: { lane: 'local-passive' }, input: { tool: 'fofa_search' } }))
  assert.equal(blocked.status, 'blocked')
  assert.equal(called, 0)

  // Nuclei mixed good+bad returns ok:false + parse_error; unknown parser fails
  const mixed = normalizeOutput('nuclei', '{"template-id":"ok","info":{"name":"ok","severity":"info"}}\n{broken')
  assert.equal(mixed.ok, false)
  assert.equal(mixed.parse_error.code, 'parse-failed')
  assert.equal(mixed.observations.length, 1)
  const unk = normalizeOutput('nuclei@99.x', 'hi', { fallbackToGeneric: false })
  assert.equal(unk.ok, false)
  assert.equal(unk.parse_error.code, 'parse-failed')
})

test('R9 (#14,#15,#18,#19,#20): CIDR scope, no phantom engagement, CLI NUL TDZ fix, 22-step chain, corrupt runtime.db degrade', async (t) => {
  const { dir, rm } = mkTemp(t)
  const svc = new RuntimeService(dir)
  t.after(async () => { await svc.close(); rm() })

  // IPv4 & IPv6 CIDR scope
  const sc = createSurfaceScope(['10.0.0.0/24', '2001:db8::/32'])
  assert.equal(sc.allows('10.0.0.5').allowed, true)
  assert.equal(sc.allows('10.0.1.5').allowed, false)
  assert.equal(sc.allows('2001:db8::1').allowed, true)
  assert.equal(sc.allows('2001:db9::1').allowed, false)

  // Read-only UI query must NOT create phantom dir/db
  const res = handleRuntimeOp({ redteamRuntime: svc }, { root: dir }, { op: 'campaignList', engagement: 'typo-phantom' })
  assert.deepEqual(res.campaigns, [])
  assert.equal(fs.existsSync(path.join(dir, 'engagements', 'typo-phantom')), false)
  const rStore = new RedteamStore(dir)
  fs.mkdirSync(path.join(dir, 'engagements', 'orphan-only'), { recursive: true })
  assert.equal(rStore.listEngagements().some((e) => e.id === 'orphan-only'), false)
  rStore.close()

  // CLI synchronous spawn throw (NUL byte) returns ToolResult cleanly (no TDZ)
  const cli = new CliAdapter({ allowArbitraryBinary: true })
  const nulRes = await cli.invoke(buildToolRequest({ engagement_id: 'e', adapter: 'cli', capability: 'evidence.parse', execution: { lane: 'local-passive' }, input: { binary: 'bad\0bin', args: [] } }))
  assert.equal(nulRes.ok, false)
  assert.equal(nulRes.error.code, 'adapter-unavailable')

  // 22-step serial campaign finishes (no silent 20-wave stop)
  saveRuntimeMode(dir, 'fixture')
  const chainTasks = Array.from({ length: 22 }, (_, i) => ({
    task_key: `step-${i}`,
    capability: 'fixture.echo',
    lane: 'fixture',
    depends_on: i === 0 ? [] : [`step-${i - 1}`],
  }))
  const c22 = svc.planCampaign({ engagementId: 'eng-22', name: 'chain22', tasks: chainTasks })
  const settled = await svc.schedulerOf('eng-22').runUntilSettled(c22.id)
  assert.equal(settled.settled, true)
  assert.equal(settled.campaign.status, 'succeeded')
  assert.equal(settled.truncated, false)

  // Corrupt 0-byte runtime.db degrades cleanly & markdown escapes pipes/newlines
  const badDir = path.join(dir, 'engagements', 'eng-bad')
  fs.mkdirSync(badDir, { recursive: true })
  fs.writeFileSync(path.join(badDir, 'runtime.db'), '')
  const prov = readRuntimeProvenance(badDir)
  assert.equal(prov.degraded, true)
  assert.match(renderProvenanceMarkdown(prov), /降级提示/)
  const escaped = renderProvenanceMarkdown({
    degraded: false,
    campaigns: [{}],
    events_count: 1,
    runs: [{ id: '1234567890', task_key: 'a|b\nc', role: 'r|1', adapter: 'fix', adapter_version: '1', lane: 'fixture', status: 'succeeded', exit_code: 0, stdout_ref: 'artifacts/abcdef123456789' }],
  })
  assert.match(escaped, /a\\\|b c/)
})

test('VPS user@host[:port] parsing prevents root@user@host and user preset self-heals campaign-tools', (t) => {
  const p1 = parseVpsEndpoint('ops@192.0.2.10', 'root', 22)
  assert.deepEqual(p1, { host: '192.0.2.10', user: 'ops', port: 22 })
  const p2 = parseVpsEndpoint('deploy@example.test:2222', 'root', 22)
  assert.deepEqual(p2, { host: 'example.test', user: 'deploy', port: 2222 })
  const p3 = parseVpsEndpoint('192.0.2.20', 'root', 22)
  assert.deepEqual(p3, { host: '192.0.2.20', user: 'root', port: 22 })
  const p4 = parseVpsEndpoint('ssh://admin@[2001:db8::1]:2200', 'root', 22)
  assert.deepEqual(p4, { host: '2001:db8::1', user: 'admin', port: 2200 })

  const vps = new VpsAdapter({ host: 'ops@192.0.2.10' })
  const sshArgs = vps.buildSshArgs(['echo', 'ok'])
  assert.ok(sshArgs.includes('ops@192.0.2.10'))
  assert.equal(sshArgs.some((a) => a.includes('root@ops@')), false)

  // User preset self-heal inserts redteam-campaign-tools idempotently while keeping existing content
  const { dir, rm } = mkTemp(t, 'dsh-preset-')
  t.after(rm)
  const yml = path.join(dir, 'agent.cordis.yml')
  fs.writeFileSync(yml, '- id: anchor-gate\n  name: ./anchor-gate.mjs\n\n- id: redteam-tools\n  name: dsh-purge/redteam/tools\n\n- id: custom-keep\n  name: custom\n', 'utf8')
  assert.equal(ensureCampaignToolsRow(dir), 'inserted')
  const updated = fs.readFileSync(yml, 'utf8')
  assert.match(updated, /- id: redteam-campaign-tools\n  name: dsh-purge\/redteam\/campaign-tools/)
  assert.match(updated, /custom-keep/)
  assert.equal(ensureCampaignToolsRow(dir), 'kept')
})
