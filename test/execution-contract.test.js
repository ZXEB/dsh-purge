import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildIdempotencyKey,
  buildToolRequest,
  validateToolResult,
} from '../lib/redteam/execution/contract.js'
import { ExecutionError, redactCommandDisplay, redactText } from '../lib/redteam/execution/errors.js'
import { AdapterRouter, enforceEgressPolicy } from '../lib/redteam/execution/router.js'
import { FixtureAdapter } from '../lib/redteam/execution/adapters/fixture.js'
import { EvidenceWriter, assertWithinDir, truncateForModel } from '../lib/redteam/evidence/artifacts.js'
import { normalizeOutput } from '../lib/redteam/evidence/normalizer.js'

test('ToolRequest canonical idempotency key is deterministic across property order', () => {
  const k1 = buildIdempotencyKey({ engagement_id: 'eng-a', adapter: 'fixture', capability: 'web.fingerprint', lane: 'fixture', input: { b: 2, a: 1 } })
  const k2 = buildIdempotencyKey({ engagement_id: 'eng-a', adapter: 'fixture', capability: 'web.fingerprint', lane: 'fixture', input: { a: 1, b: 2 } })
  const k3 = buildIdempotencyKey({ engagement_id: 'eng-b', adapter: 'fixture', capability: 'web.fingerprint', lane: 'fixture', input: { a: 1, b: 2 } })
  assert.equal(k1, k2)
  assert.notEqual(k1, k3)
})

test('egress policy blocks active capability off vps-active lane', () => {
  assert.equal(enforceEgressPolicy({ capability: 'vuln.nuclei-scan', lane: 'vps-active' }), true)
  assert.equal(enforceEgressPolicy({ capability: 'vuln.nuclei-scan', lane: 'fixture' }), true)
  assert.equal(enforceEgressPolicy({ capability: 'recon.passive-fofa', lane: 'local-passive' }), true)
  assert.throws(
    () => enforceEgressPolicy({ capability: 'vuln.nuclei-scan', lane: 'local-passive' }),
    (err) => err instanceof ExecutionError && err.code === 'egress-violation',
  )
  assert.throws(
    () => enforceEgressPolicy({ capability: 'internal.fscan', lane: 'sandbox' }),
    (err) => err instanceof ExecutionError && err.code === 'egress-violation',
  )
})

test('router gates runtimeMode=off/shadow/fixture cleanly', () => {
  const router = new AdapterRouter()
  router.register(new FixtureAdapter())
  assert.throws(
    () => router.resolve({ capability: 'fixture.echo', lane: 'fixture', runtimeMode: 'off' }),
    (err) => err.code === 'adapter-unavailable',
  )
  assert.throws(
    () => router.resolve({ capability: 'fixture.echo', lane: 'fixture', runtimeMode: 'shadow' }),
    (err) => err.code === 'adapter-unavailable',
  )
  assert.throws(
    () => router.resolve({ capability: 'recon.passive-fofa', lane: 'local-passive', runtimeMode: 'fixture' }),
    (err) => err.code === 'egress-violation',
  )
  const resolved = router.resolve({ capability: 'web.fingerprint', lane: 'fixture', runtimeMode: 'fixture' })
  assert.equal(resolved.descriptor.id, 'fixture')
})

test('fixture adapter supports succeed, fail, timeout, cancel, and parse-failed with redaction', async () => {
  const adapter = new FixtureAdapter()
  const okReq = buildToolRequest({ engagement_id: 'e1', adapter: 'fixture', capability: 'fixture.echo', input: { target: 'demo.test' } })
  const okRes = await adapter.invoke(okReq)
  assert.equal(okRes.ok, true)
  assert.equal(okRes.status, 'succeeded')
  assert.equal(okRes.observations.length, 1)

  const failReq = buildToolRequest({ engagement_id: 'e1', adapter: 'fixture', capability: 'fixture.fail', input: { mode: 'fail', retryable: true, error_message: 'boom token=supersecret123' } })
  const failRes = await adapter.invoke(failReq)
  assert.equal(failRes.ok, false)
  assert.equal(failRes.status, 'failed')
  assert.equal(failRes.error.retryable, true)
  assert.equal(failRes.error.message.includes('supersecret123'), false)

  const timeoutReq = buildToolRequest({
    engagement_id: 'e1',
    adapter: 'fixture',
    capability: 'fixture.sleep',
    execution: { lane: 'fixture', timeout_ms: 40 },
    input: { delay_ms: 400 },
  })
  const timeoutRes = await adapter.invoke(timeoutReq)
  assert.equal(timeoutRes.status, 'timeout')
  assert.equal(timeoutRes.error.code, 'timeout')

  const cancelReq = buildToolRequest({
    engagement_id: 'e1',
    adapter: 'fixture',
    capability: 'fixture.sleep',
    execution: { lane: 'fixture', timeout_ms: 5000 },
    input: { delay_ms: 5000 },
  })
  const runPromise = adapter.invoke(cancelReq)
  setTimeout(() => adapter.cancel(cancelReq.run_id), 25)
  const cancelRes = await runPromise
  assert.equal(cancelRes.status, 'cancelled')
  assert.equal(cancelRes.error.code, 'cancelled')

  const badReq = buildToolRequest({
    engagement_id: 'e1',
    adapter: 'fixture',
    capability: 'vuln.nuclei-scan',
    input: { mode: 'bad-output', parser: 'nuclei', stdout: 'NOT-JSONL-V3' },
  })
  const badRes = await adapter.invoke(badReq)
  assert.equal(badRes.ok, false)
  assert.equal(badRes.error.code, 'parse-failed')
})

test('EvidenceWriter persists raw artifacts atomically with SHA-256 and enforces path containment', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ev 中文 '))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const writer = new EvidenceWriter(tmp)
  assert.throws(() => assertWithinDir(tmp, path.join(tmp, '..', 'escape.txt')))

  const req = buildToolRequest({ engagement_id: 'e1', adapter: 'fixture', capability: 'web.fingerprint', input: { target: 'x.test' } })
  const big = 'A'.repeat(200_000)
  const res = validateToolResult({
    ok: true,
    status: 'succeeded',
    run_id: req.run_id,
    observations: [],
    command: { display: 'curl -H "Authorization: Bearer abcdefghijklmnop" https://x.test', exit_code: 0 },
  })
  const saved = writer.writeRunArtifacts(req, { stdout: big, stderr: 'warn', commandDisplay: res.command.display }, res)
  assert.ok(fs.existsSync(path.join(saved.runDir, 'request.json')))
  assert.ok(fs.existsSync(path.join(saved.runDir, 'result.json')))
  assert.ok(fs.existsSync(path.join(saved.runDir, 'stdout.bin')))
  assert.equal(fs.readFileSync(path.join(saved.runDir, 'command.redacted.txt'), 'utf8').includes('abcdefghijklmnop'), false)
  assert.equal(saved.stdoutBytes, 200_000)

  const truncated = truncateForModel(big, 1024)
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.total_bytes, 200_000)
  assert.match(truncated.text, /truncated/)
})

test('normalizeOutput handles valid Nuclei v3 JSONL, parse-failed fallback, bad UTF-8, and empty output', () => {
  const sample = JSON.stringify({
    'template-id': 'CVE-2024-0001',
    type: 'http',
    host: 'https://demo.test',
    'matched-at': 'https://demo.test/api',
    info: { name: 'Sample Issue', severity: 'high', tags: ['cve'], classification: { 'cve-id': ['CVE-2024-0001'] } },
    'matcher-status': true,
  })
  const ok = normalizeOutput('nuclei', sample)
  assert.equal(ok.ok, true)
  assert.equal(ok.observations.length, 1)
  assert.equal(ok.observations[0].severity, 'high')

  const bad = normalizeOutput('nuclei', '{not-json', { fallbackToGeneric: true })
  assert.equal(bad.ok, false)
  assert.equal(bad.parse_error.code, 'parse-failed')
  assert.equal(bad.observations.length, 1)
  assert.equal(bad.observations[0].kind, 'raw-summary')

  const empty = normalizeOutput('nuclei', '')
  assert.equal(empty.ok, true)
  assert.equal(empty.observations.length, 0)

  const badUtf8 = normalizeOutput('nuclei', Buffer.from([0xff, 0xfe, 0x61]), { fallbackToGeneric: true })
  assert.equal(badUtf8.ok, false)
  assert.equal(badUtf8.parse_error.code, 'parse-failed')
  assert.match(badUtf8.warnings.join(','), /fallback-to-generic/)

  assert.equal(redactText('api_key=my_secret_value_123').includes('my_secret_value_123'), false)
  assert.match(redactCommandDisplay('nuclei', ['-u', 'https://a', '-H', 'Bearer secret_token_xyz'], ['FOFA_KEY']), /\[env_refs:FOFA_KEY\]/)
})
