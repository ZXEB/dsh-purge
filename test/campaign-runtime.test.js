import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { RuntimeService } from '../lib/redteam/campaign/service.js'
import { RuntimeStore } from '../lib/redteam/campaign/store.js'
import { validateAndCompilePlan } from '../lib/redteam/campaign/planner.js'
import { buildCampaignTools } from '../lib/redteam/campaign/tools.js'
import { FixtureAdapter } from '../lib/redteam/execution/adapters/fixture.js'
import { AdapterRouter } from '../lib/redteam/execution/router.js'
import { runtimeModeOf, saveRuntimeMode } from '../lib/redteam/settings.js'

function mkRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rt-中文 空格-'))
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('DAG validation: topological order, cycle detection, and self-dependency rejection', () => {
  const ok = validateAndCompilePlan({
    engagementId: 'eng1',
    name: 't',
    tasks: [
      { task_key: 'c', role: 'vuln-scan', capability: 'fixture.echo', depends_on: ['a', 'b'] },
      { task_key: 'b', role: 'assess', capability: 'fixture.echo', depends_on: ['a'] },
      { task_key: 'a', role: 'recon', capability: 'fixture.echo' },
    ],
  })
  assert.deepEqual(ok.topo_order, ['a', 'b', 'c'])

  assert.throws(
    () => validateAndCompilePlan({
      engagementId: 'eng1',
      tasks: [
        { task_key: 'a', capability: 'fixture.echo', depends_on: ['b'] },
        { task_key: 'b', capability: 'fixture.echo', depends_on: ['a'] },
      ],
    }),
    /Cycle detected/,
  )

  assert.throws(
    () => validateAndCompilePlan({
      engagementId: 'eng1',
      tasks: [{ task_key: 'self', capability: 'fixture.echo', depends_on: ['self'] }],
    }),
    /Self-dependency/,
  )
})

test('DAG failure propagation vs conditional any-join', async (t) => {
  const { dir: root, cleanup } = mkRoot(t)
  const svc = new RuntimeService(root)
  t.after(async () => { await svc.close(); cleanup() })
  assert.equal(runtimeModeOf(root, {}), 'off')
  saveRuntimeMode(root, 'fixture')

  const camp = svc.planCampaign({
    engagementId: 'eng-join',
    name: 'join-test',
    tasks: [
      { task_key: 'p1', role: 'recon', capability: 'fixture.fail', lane: 'fixture', retry_limit: 0, input: { mode: 'fail', retryable: false } },
      { task_key: 'p2', role: 'recon', capability: 'fixture.echo', lane: 'fixture', input: { target: 'ok' } },
      { task_key: 'strict_child', role: 'assess', capability: 'fixture.echo', lane: 'fixture', depends_on: ['p1', 'p2'], join_policy: 'all' },
      { task_key: 'any_child', role: 'assess', capability: 'fixture.echo', lane: 'fixture', depends_on: ['p1', 'p2'], join_policy: 'any' },
    ],
  })
  const out = await svc.schedulerOf('eng-join').runUntilSettled(camp.id)
  const byKey = Object.fromEntries(out.campaign.tasks.map((x) => [x.task_key, x]))
  assert.equal(byKey.p1.status, 'failed')
  assert.equal(byKey.p2.status, 'succeeded')
  assert.equal(byKey.strict_child.status, 'blocked')
  assert.equal(byKey.any_child.status, 'succeeded')
})

test('Scenario A: duplicate submission reuses succeeded run via idempotency key', async (t) => {
  const { dir: root, cleanup } = mkRoot(t)
  const fixture = new FixtureAdapter()
  const router = new AdapterRouter()
  router.register(fixture)
  const svc = new RuntimeService(root, { router, skipDefaultFixture: true })
  t.after(async () => { await svc.close(); cleanup() })
  saveRuntimeMode(root, 'fixture')

  const taskDef = [{ task_key: 'scan-1', role: 'vuln-scan', capability: 'fixture.echo', lane: 'fixture', input: { target: 'a.test' } }]
  const c1 = svc.planCampaign({ engagementId: 'eng-a', name: 'c1', tasks: taskDef })
  await svc.schedulerOf('eng-a').runUntilSettled(c1.id)
  assert.equal(fixture.callCount, 1)

  const c2 = svc.planCampaign({ engagementId: 'eng-a', name: 'c2', tasks: taskDef })
  const res2 = await svc.schedulerOf('eng-a').runUntilSettled(c2.id)
  assert.equal(fixture.callCount, 1, 'adapter MUST NOT be invoked twice for identical succeeded idempotency_key')
  const runs = svc.storeOf('eng-a').listRuns(c2.id)
  assert.equal(runs.length, 1)
  assert.ok(runs[0].reused_from_run_id)
  assert.equal(res2.campaign.status, 'succeeded')
})

test('Scenario B: restart recovery marks in-flight running as needs-reconcile, leased as stale, preserves succeeded', async (t) => {
  const { dir: root, cleanup } = mkRoot(t)
  const engDir = path.join(root, 'engagements', 'eng-rec')
  const store1 = new RuntimeStore('eng-rec', engDir)
  const plan = validateAndCompilePlan({
    engagementId: 'eng-rec',
    name: 'recovery',
    tasks: [
      { task_key: 'done', capability: 'fixture.echo', lane: 'fixture' },
      { task_key: 'inflight', capability: 'fixture.echo', lane: 'fixture' },
      { task_key: 'leased_only', capability: 'fixture.echo', lane: 'fixture' },
    ],
  })
  const camp = store1.createCampaign(plan)
  const doneTask = camp.tasks.find((x) => x.task_key === 'done')
  const inflightTask = camp.tasks.find((x) => x.task_key === 'inflight')
  const leasedTask = camp.tasks.find((x) => x.task_key === 'leased_only')

  const l1 = store1.acquireLease({ campaignId: camp.id, taskId: doneTask.id, limit: 3 })
  store1.startRun({ campaignId: camp.id, taskId: doneTask.id, leaseId: l1.lease_id, runId: 'r-done', adapter: 'fixture', adapterVersion: '1.0.0', lane: 'fixture', idempotencyKey: 'k-done' })
  store1.completeRun({ campaignId: camp.id, taskId: doneTask.id, leaseId: l1.lease_id, runId: 'r-done', result: { status: 'succeeded', observations: [], metrics: {} } })

  const l2 = store1.acquireLease({ campaignId: camp.id, taskId: inflightTask.id, limit: 3 })
  store1.startRun({ campaignId: camp.id, taskId: inflightTask.id, leaseId: l2.lease_id, runId: 'r-inflight', adapter: 'fixture', adapterVersion: '1.0.0', lane: 'fixture', idempotencyKey: 'k-in' })

  store1.acquireLease({ campaignId: camp.id, taskId: leasedTask.id, limit: 3 })
  store1.close()

  // Simulate host restart using same runtime.db
  const store2 = new RuntimeStore('eng-rec', engDir)
  t.after(() => { store2.close(); cleanup() })
  const report = store2.recoverOnStartup(new Date(), { forceAllActive: true })
  assert.equal(report.untouched_succeeded, 1)
  assert.equal(report.needs_reconcile_tasks.includes(inflightTask.id), true)
  assert.equal(report.stale_tasks.includes(leasedTask.id), true)
  assert.equal(store2.getTask(doneTask.id).status, 'succeeded')
  assert.equal(store2.getTask(inflightTask.id).status, 'needs-reconcile')
  assert.equal(store2.getTask(leasedTask.id).status, 'stale')
})

test('Scenario C: lease contention enforces cap=3, heartbeat, TTL expiry, and release recovery', (t) => {
  const { dir: root, cleanup } = mkRoot(t)
  const store = new RuntimeStore('eng-lease', path.join(root, 'engagements', 'eng-lease'))
  t.after(() => { store.close(); cleanup() })
  const plan = validateAndCompilePlan({
    engagementId: 'eng-lease',
    name: 'lease-test',
    tasks: Array.from({ length: 5 }, (_, i) => ({ task_key: `t${i}`, capability: 'fixture.echo', lane: 'fixture' })),
  })
  const camp = store.createCampaign(plan)
  const t0 = new Date('2030-01-01T00:00:00.000Z')
  const acquired = camp.tasks.map((task) => store.acquireLease({ campaignId: camp.id, taskId: task.id, limit: 3, ttlMs: 1000, now: t0 }))
  assert.equal(acquired.filter((a) => a.acquired).length, 3)
  assert.equal(acquired.filter((a) => !a.acquired && a.reason === 'quota-exceeded').length, 2)

  // Heartbeat extends lease 0; leases 1 & 2 expire after 1001ms
  const tMid = new Date(t0.getTime() + 600)
  assert.equal(store.heartbeatLease(acquired[0].lease_id, 2000, tMid).ok, true)
  const tAfter = new Date(t0.getTime() + 1500)
  const a4 = store.acquireLease({ campaignId: camp.id, taskId: camp.tasks[3].id, limit: 3, ttlMs: 1000, now: tAfter })
  assert.equal(a4.acquired, true)
  assert.equal(store.activeLeaseCount(tAfter), 2)

  store.releaseLease(a4.lease_id, tAfter)
  assert.equal(store.activeLeaseCount(tAfter), 1)
})

test('Scenario D: dual engagement isolation and persistent session bindings', async (t) => {
  const { dir: root, cleanup } = mkRoot(t)
  const svc = new RuntimeService(root)
  saveRuntimeMode(root, 'fixture')
  svc.bindSession('sess-A', 'eng-A', 'sess-A')
  svc.bindSession('sess-B', 'eng-B', 'sess-B')

  const cA = svc.planCampaign({ engagementId: 'eng-A', name: 'A', tasks: [{ task_key: 'a1', capability: 'fixture.echo', lane: 'fixture', input: { target: 'alpha.test' } }] })
  const cB = svc.planCampaign({ engagementId: 'eng-B', name: 'B', tasks: [{ task_key: 'b1', capability: 'fixture.echo', lane: 'fixture', input: { target: 'beta.test' } }] })
  await svc.schedulerOf('eng-A').runUntilSettled(cA.id)
  await svc.schedulerOf('eng-B').runUntilSettled(cB.id)

  assert.equal(svc.storeOf('eng-A').getCampaign(cB.id), null)
  assert.equal(svc.storeOf('eng-B').getCampaign(cA.id), null)
  assert.equal(svc.storeOf('eng-A').listRuns().length, 1)
  assert.equal(svc.storeOf('eng-B').listRuns().length, 1)
  svc.closeSync()

  // Restart service: session bindings persist in runtime-global.db
  const svc2 = new RuntimeService(root)
  t.after(async () => { await svc2.close(); cleanup() })
  assert.equal(svc2.getBinding('sess-A').engagement_id, 'eng-A')
  assert.equal(svc2.getBinding('sess-B').engagement_id, 'eng-B')
})

test('shadow mode simulates ready tasks without invoking adapter, and 7 campaign tools register cleanly', async (t) => {
  const { dir: root, cleanup } = mkRoot(t)
  const fixture = new FixtureAdapter()
  const router = new AdapterRouter()
  router.register(fixture)
  const svc = new RuntimeService(root, { router, skipDefaultFixture: true })
  t.after(async () => { await svc.close(); cleanup() })
  saveRuntimeMode(root, 'shadow')

  const camp = svc.planCampaign({
    engagementId: 'eng-sh',
    name: 'shadow',
    tasks: [{ task_key: 's1', capability: 'fixture.echo', lane: 'fixture' }],
  })
  // Shadow mode simulates ready tasks without invoking adapter and marks status 'simulated'.
  const res = await svc.schedulerOf('eng-sh').runUntilSettled(camp.id)
  assert.equal(fixture.callCount, 0)
  assert.equal(res.shadow_simulated.length, 1)
  assert.equal(res.shadow_simulated[0].action, 'would-run')
  assert.equal(res.campaign.status, 'simulated')

  const tools = buildCampaignTools({ redteamRuntime: svc }, (def) => def)
  assert.equal(tools.length, 7)
  assert.deepEqual(tools.map((x) => x.name), [
    'redteam_campaign_plan',
    'redteam_campaign_control',
    'redteam_campaign_status',
    'redteam_task_control',
    'redteam_run_get',
    'redteam_adapter_list',
    'redteam_adapter_preflight',
  ])
})
