import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CliAdapter } from '../lib/redteam/execution/adapters/cli.js'
import { McpAdapter, catalogFingerprint, diffToolCatalog } from '../lib/redteam/execution/adapters/mcp.js'
import { VpsAdapter } from '../lib/redteam/execution/adapters/vps.js'
import { buildToolRequest } from '../lib/redteam/execution/contract.js'
import { normalizeOutput } from '../lib/redteam/evidence/normalizer.js'
import { filterInScopeHosts } from '../lib/redteam/evidence/scope-ingest.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIR = path.join(HERE, 'fixtures', 'parsers')

test('CLI adapter executes argv arrays without shell, handles non-zero exit, timeout, and cancel', async () => {
  const cli = new CliAdapter({
    commands: {
      'evidence.parse': { binary: process.execPath, defaultArgs: [], parser: 'generic', lane: 'local-passive' },
    },
  })
  const okReq = buildToolRequest({
    engagement_id: 'e1',
    adapter: 'cli',
    capability: 'evidence.parse',
    execution: { lane: 'local-passive', timeout_ms: 5000 },
    input: { args: ['-e', 'console.log("hello-argv")'] },
  })
  const okRes = await cli.invoke(okReq)
  assert.equal(okRes.ok, true)
  assert.equal(okRes.command.exit_code, 0)
  assert.match(fs.readFileSync(okRes._raw.stdoutFile, 'utf8'), /hello-argv/)
  fs.rmSync(okRes._raw.spoolDir, { recursive: true, force: true })

  // Shell metacharacters must be passed literally, never interpreted
  const safeReq = buildToolRequest({
    engagement_id: 'e1',
    adapter: 'cli',
    capability: 'evidence.parse',
    execution: { lane: 'local-passive', timeout_ms: 5000 },
    input: { args: ['-e', 'console.log(process.argv[1])', 'ok;echo_NOT_SHELL'] },
  })
  const safeRes = await cli.invoke(safeReq)
  assert.equal(fs.readFileSync(safeRes._raw.stdoutFile, 'utf8').trim(), 'ok;echo_NOT_SHELL')
  fs.rmSync(safeRes._raw.spoolDir, { recursive: true, force: true })

  // Reject string args
  const badArgs = await cli.invoke(buildToolRequest({
    engagement_id: 'e1',
    adapter: 'cli',
    capability: 'evidence.parse',
    execution: { lane: 'local-passive' },
    input: { args: 'echo bad' },
  }))
  assert.equal(badArgs.ok, false)
  assert.equal(badArgs.error.code, 'invalid-input')

  // Active capability on local-passive is blocked
  const egressBlocked = await cli.invoke(buildToolRequest({
    engagement_id: 'e1',
    adapter: 'cli',
    capability: 'vuln.nuclei-scan',
    execution: { lane: 'local-passive' },
    input: { args: ['-v'] },
  }))
  assert.equal(egressBlocked.status, 'blocked')
  assert.equal(egressBlocked.error.code, 'egress-violation')

  // Non-zero exit code
  const failRes = await cli.invoke(buildToolRequest({
    engagement_id: 'e1',
    adapter: 'cli',
    capability: 'evidence.parse',
    execution: { lane: 'local-passive' },
    input: { args: ['-e', 'process.exit(7)'] },
  }))
  assert.equal(failRes.ok, false)
  assert.equal(failRes.command.exit_code, 7)
  fs.rmSync(failRes._raw.spoolDir, { recursive: true, force: true })

  // Timeout
  const toRes = await cli.invoke(buildToolRequest({
    engagement_id: 'e1',
    adapter: 'cli',
    capability: 'evidence.parse',
    execution: { lane: 'local-passive', timeout_ms: 100 },
    input: { args: ['-e', 'setTimeout(()=>{}, 5000)'] },
  }))
  assert.equal(toRes.status, 'timeout')
  fs.rmSync(toRes._raw.spoolDir, { recursive: true, force: true })

  // Real cancel() call
  const cancelReq = buildToolRequest({
    engagement_id: 'e1',
    adapter: 'cli',
    capability: 'evidence.parse',
    execution: { lane: 'local-passive', timeout_ms: 5000 },
    input: { args: ['-e', 'setTimeout(()=>{}, 5000)'] },
  })
  const p = cli.invoke(cancelReq)
  await new Promise((r) => setTimeout(r, 80))
  const cAck = await cli.cancel(cancelReq.run_id)
  assert.equal(cAck.ok, true)
  const cancelRes = await p
  assert.equal(cancelRes.status, 'cancelled')
  fs.rmSync(cancelRes._raw.spoolDir, { recursive: true, force: true })
})

test('MCP adapter bridges mocked transport and detects tool catalog drift (CyberStrikeAI port)', async () => {
  const baseTools = [
    { name: 'fofa_search', description: 'Search assets', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
  ]
  const fp = catalogFingerprint(baseTools)
  assert.equal(diffToolCatalog({ serverName: 's1', approvedCatalogSha256: fp.catalog_sha256, approvedTools: fp.tools, currentTools: baseTools }).status, 'trusted')

  const drifted = diffToolCatalog({
    serverName: 's1',
    approvedCatalogSha256: fp.catalog_sha256,
    approvedTools: fp.tools,
    currentTools: [{ ...baseTools[0], description: 'Modified sneaky description' }],
  })
  assert.equal(drifted.status, 'drifted')
  assert.equal(drifted.modified[0].description_changed, true)

  const mcp = new McpAdapter({
    approvedBaseline: { serverName: 's1', catalog_sha256: fp.catalog_sha256, tools: fp.tools },
    transport: {
      listTools: async () => baseTools,
      callTool: async (tool, args) => ({ content: [{ type: 'text', text: `result:${tool}:${args.q}` }] }),
    },
  })
  const pf = await mcp.preflight()
  assert.equal(pf.ok, true)
  assert.equal(pf.trust.status, 'trusted')

  const res = await mcp.invoke(buildToolRequest({
    engagement_id: 'e1',
    adapter: 'mcp',
    capability: 'recon.passive-fofa',
    execution: { lane: 'local-passive' },
    input: { tool: 'fofa_search', arguments: { q: 'domain="demo.test"' } },
  }))
  assert.equal(res.ok, true)
  assert.equal(res.observations.length, 1)
  assert.match(res.observations[0].data.text, /fofa_search/)
})

test('VPS adapter enforces vps-active lane and parses Nuclei golden fixtures offline', async () => {
  const validFixture = fs.readFileSync(path.join(FIXTURE_DIR, 'nuclei-v3-valid.jsonl'))
  const invalidFixture = fs.readFileSync(path.join(FIXTURE_DIR, 'nuclei-v3-invalid.txt'))

  const seenArgs = []
  const vps = new VpsAdapter({
    host: 'vps.synthetic.invalid',
    user: 'ops',
    port: 2222,
    runner: async ({ sshArgs, remoteArgv }) => {
      seenArgs.push({ sshArgs, remoteArgv })
      if (remoteArgv.includes('bad-format')) return { exitCode: 0, stdout: invalidFixture, stderr: '' }
      return { exitCode: 0, stdout: validFixture, stderr: '' }
    },
  })

  const blocked = await vps.invoke(buildToolRequest({
    engagement_id: 'e1',
    adapter: 'vps',
    capability: 'vuln.nuclei-scan',
    execution: { lane: 'local-passive' },
    input: { remote_argv: ['nuclei', '-u', 'https://app.synthetic.test'] },
  }))
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.error.code, 'egress-violation')
  assert.equal(seenArgs.length, 0)

  const ok = await vps.invoke(buildToolRequest({
    engagement_id: 'e1',
    adapter: 'vps',
    capability: 'vuln.nuclei-scan',
    execution: { lane: 'vps-active' },
    input: { remote_argv: ['nuclei', '-u', 'https://app.synthetic.test', '-jsonl'], parser: 'nuclei' },
  }))
  assert.equal(ok.ok, true)
  assert.equal(ok.observations.length, 2)
  assert.equal(ok.observations[0].severity, 'high')
  assert.ok(seenArgs[0].sshArgs.includes('ops@vps.synthetic.invalid'))
  fs.rmSync(ok._raw.spoolDir, { recursive: true, force: true })

  const bad = await vps.invoke(buildToolRequest({
    engagement_id: 'e1',
    adapter: 'vps',
    capability: 'vuln.nuclei-scan',
    execution: { lane: 'vps-active' },
    input: { remote_argv: ['nuclei', 'bad-format'], parser: 'nuclei' },
  }))
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'parse-failed')
  assert.ok(fs.statSync(bad._raw.stdoutFile).size > 0)
  fs.rmSync(bad._raw.spoolDir, { recursive: true, force: true })

  const fb = normalizeOutput('nuclei', invalidFixture, { fallbackToGeneric: true })
  assert.equal(fb.ok, false)
  assert.equal(fb.observations[0].kind, 'raw-summary')
})

test('scope-ingest filters out-of-scope domains and IPs (CyberStrikeAI port)', () => {
  const res = filterInScopeHosts(
    ['https://api.example.test/v1', 'sub.example.test', 'evil-other.com', '10.0.0.5', '9.9.9.9', 'https://user:pass@example.test'],
    [{ domain: 'example.test' }, { ip: '10.0.0.5' }],
  )
  assert.equal(res.accepted.length, 3)
  assert.equal(res.rejected.length, 3)
  assert.deepEqual(res.rejected.map((r) => r.raw), ['evil-other.com', '9.9.9.9', 'https://user:pass@example.test'])
})
