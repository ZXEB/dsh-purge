import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { RuntimeService } from '../lib/redteam/campaign/service.js'
import {
  buildFivePhaseCampaignPlan,
  buildHypothesisRecord,
  validateTaskInputForAdapter,
} from '../lib/redteam/campaign/templates.js'
import { resolveSkillWithPrecedence } from '../lib/redteam/skill-manifest.js'
import { saveRuntimeMode } from '../lib/redteam/settings.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('synthetic 5-phase campaign runs end-to-end using built-in durable outbox intel loopback', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-meth-'))
  // Uses RuntimeService's built-in onTaskSucceeded loopback handler (no test injection!)
  const svc = new RuntimeService(root)
  t.after(async () => { await svc.close(); fs.rmSync(root, { recursive: true, force: true }) })
  saveRuntimeMode(root, 'fixture')

  const plan = buildFivePhaseCampaignPlan({ engagementId: 'eng-syn', target: 'lab.synthetic.test', lane: 'fixture' })
  plan.tasks[0].input.observations = [
    { kind: 'new-domain', target: 'admin.lab.synthetic.test', title: 'Discovered subdomain', data: { intel_trigger: 'new-domain' } },
  ]
  const camp = svc.planCampaign(plan)
  const settled = await svc.schedulerOf('eng-syn').runUntilSettled(camp.id)
  assert.equal(settled.campaign.status, 'succeeded')
  assert.ok(settled.campaign.tasks.some((x) => x.task_key === 'loop-new-domain-admin.lab.synthetic.test'))

  const hypo = buildHypothesisRecord({
    hypothesis: 'Target nginx may match CVE-2025-12345',
    component: 'nginx',
    version: '1.20.1',
    candidates: ['CVE-2025-12345'],
    verdict: 'confirmed',
    evidenceRefs: ['artifacts/abc123'],
  })
  assert.equal(hypo.verdict, 'confirmed')
  assert.equal(hypo.next_action, 'exploit.verify')
})

test('non-fixture 5-phase plan compiles valid inputs for every adapter contract', () => {
  const plan = buildFivePhaseCampaignPlan({ engagementId: 'eng-prod', target: 'example.test', lane: 'vps-active' })
  assert.equal(plan.tasks.length, 8)
  for (const task of plan.tasks) {
    const chk = validateTaskInputForAdapter(task)
    assert.equal(chk.ok, true, chk.error)
  }
})

test('skill manifest resolution preserves DSH precedence and loads bundled manifests', (t) => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-'))
  t.after(() => fs.rmSync(dshHome, { recursive: true, force: true }))
  const bundledDir = path.join(REPO_ROOT, 'skills', 'redteam')

  const bundled = resolveSkillWithPrecedence('nuclei-scan', { dshHome, bundledSkillsDir: bundledDir })
  assert.equal(bundled.source, 'bundled')
  assert.equal(bundled.found, true)
  assert.equal(bundled.fallback, false)
  assert.deepEqual(bundled.manifest.requires.lanes, ['vps-active', 'fixture'])

  fs.mkdirSync(path.join(dshHome, 'redteam', 'skills'), { recursive: true })
  fs.writeFileSync(path.join(dshHome, 'redteam', 'skills', 'nuclei-scan.md'), '# user override\n')
  const userRt = resolveSkillWithPrecedence('nuclei-scan', { dshHome, bundledSkillsDir: bundledDir })
  assert.equal(userRt.source, 'user-redteam')
  assert.equal(userRt.fallback, true)

  fs.mkdirSync(path.join(dshHome, 'skills', 'nuclei-scan'), { recursive: true })
  fs.writeFileSync(path.join(dshHome, 'skills', 'nuclei-scan', 'SKILL.md'), '# global override\n')
  const userGlobal = resolveSkillWithPrecedence('nuclei-scan', { dshHome, bundledSkillsDir: bundledDir })
  assert.equal(userGlobal.source, 'user-global')
})

test('single-source-of-truth prompt compiler passes --check', () => {
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-prompts.mjs'), '--check'], { encoding: 'utf8' })
  assert.match(out, /prompts bundle OK/)
})
