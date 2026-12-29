import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { RuntimeService } from '../lib/redteam/campaign/service.js'
import { handleRuntimeOp } from '../lib/redteam/ui.js'
import { readRuntimeProvenance, renderProvenanceMarkdown } from '../lib/redteam/report-provenance.js'
import { saveRuntimeMode } from '../lib/redteam/settings.js'

test('UI runtime ops share Host RuntimeService state and provenance appendix stays additive', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ui-rt-'))
  const svc = new RuntimeService(root)
  t.after(async () => { await svc.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const fakeCtx = { redteamRuntime: svc }
  const fakeStore = { root, activeEngagementId: () => 'eng-ui' }

  // Default mode is off
  const st0 = handleRuntimeOp(fakeCtx, fakeStore, { op: 'runtimeStatus' })
  assert.equal(st0.ok, true)
  assert.equal(st0.runtime_mode, 'off')

  // No runtime.db yet -> provenance markdown is empty (existing report unchanged)
  assert.equal(readRuntimeProvenance(path.join(root, 'engagements', 'eng-ui')), null)
  assert.equal(renderProvenanceMarkdown(null), '')

  // Enable fixture mode through UI op
  const sv = handleRuntimeOp(fakeCtx, fakeStore, { op: 'runtimeModeSave', mode: 'fixture' })
  assert.equal(sv.ok, true)
  assert.equal(sv.runtime_mode, 'fixture')
  assert.equal(svc.runtimeMode(), 'fixture')

  const camp = svc.planCampaign({
    engagementId: 'eng-ui',
    name: 'ui-camp',
    tasks: [{ task_key: 'u1', role: 'recon', capability: 'fixture.echo', lane: 'fixture', input: { target: 'ui.test' } }],
  })
  await svc.schedulerOf('eng-ui').runUntilSettled(camp.id)

  const list = handleRuntimeOp(fakeCtx, fakeStore, { op: 'campaignList' })
  assert.equal(list.ok, true)
  assert.equal(list.campaigns.length, 1)

  const runs = handleRuntimeOp(fakeCtx, fakeStore, { op: 'campaignRuns', campaign_id: camp.id })
  assert.equal(runs.ok, true)
  assert.equal(runs.runs.length, 1)

  const budget = handleRuntimeOp(fakeCtx, fakeStore, { op: 'campaignBudget', active_subagents: 1 })
  assert.equal(budget.budget.subagent_slots.active, 1)
  assert.equal(budget.budget.execution_leases.active, 0)

  const prov = readRuntimeProvenance(path.join(root, 'engagements', 'eng-ui'))
  assert.ok(prov)
  assert.equal(prov.runs.length, 1)
  const md = renderProvenanceMarkdown(prov)
  assert.match(md, /Runtime v2 运行溯源/)
  assert.match(md, /fixture@1\.0\.0/)
  assert.match(md, /`u1`/)

  // Unknown op falls through (returns undefined) so legacy ops stay untouched
  assert.equal(handleRuntimeOp(fakeCtx, fakeStore, { op: 'stats' }), undefined)

  // Strict Cordis context simulation: direct ctx.redteamRuntime throws without inject, ctx.get() works
  const strictCtx = {
    get redteamRuntime() { throw new Error('cannot get property "redteamRuntime" without inject') },
    get(key) { return key === 'redteamRuntime' ? svc : undefined },
  }
  const stStrict = handleRuntimeOp(strictCtx, fakeStore, { op: 'runtimeStatus' })
  assert.equal(stStrict.ok, true)
  assert.equal(stStrict.available, true)
  assert.equal(handleRuntimeOp(strictCtx, fakeStore, { op: 'engagements' }), undefined)
})
