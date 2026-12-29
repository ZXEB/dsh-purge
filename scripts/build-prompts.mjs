#!/usr/bin/env node
/**
 * Single-source-of-truth prompt compiler (P4).
 * Reads `prompts/policy.*.md` + `prompts/roles/*.md` and emits deterministic
 * `lib/redteam/generated/prompts-bundle.json` (preserving user custom overrides).
 * Supports `--check` to verify the generated artifact is up-to-date.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PROMPTS_DIR = path.join(ROOT, 'prompts')
const OUT_FILE = path.join(ROOT, 'lib', 'redteam', 'generated', 'prompts-bundle.json')
const CHECK_ONLY = process.argv.includes('--check')

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex')
}

function readMd(rel) {
  return fs.readFileSync(path.join(PROMPTS_DIR, rel), 'utf8').trim()
}

const policies = {
  common: readMd('policy.common.md'),
  evidence: readMd('policy.evidence.md'),
  egress: readMd('policy.egress.md'),
}

const roleFiles = fs.readdirSync(path.join(PROMPTS_DIR, 'roles'))
  .filter((f) => f.endsWith('.md'))
  .sort()

const roles = {}
const hashes = {}
for (const f of roleFiles) {
  const role = path.basename(f, '.md')
  const roleBody = readMd(path.join('roles', f))
  const compiled = [roleBody, policies.common, policies.evidence, policies.egress].join('\n\n')
  roles[role] = compiled
  hashes[role] = sha256(compiled)
}

const bundle = {
  schema_version: '1.0',
  source_dir: 'prompts/',
  policy_hashes: Object.fromEntries(Object.entries(policies).map(([k, v]) => [k, sha256(v)])),
  role_hashes: hashes,
  roles,
}
const json = JSON.stringify(bundle, null, 2) + '\n'

if (CHECK_ONLY) {
  if (!fs.existsSync(OUT_FILE)) {
    console.error('MISSING generated prompts bundle:', OUT_FILE)
    process.exit(1)
  }
  const existing = fs.readFileSync(OUT_FILE, 'utf8')
  if (existing !== json) {
    console.error('STALE generated prompts bundle; run node scripts/build-prompts.mjs')
    process.exit(1)
  }
  console.log(`prompts bundle OK (${roleFiles.length} roles)`)
} else {
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true })
  fs.writeFileSync(OUT_FILE, json, 'utf8')
  console.log(`built ${OUT_FILE} (${roleFiles.length} roles)`)
}
