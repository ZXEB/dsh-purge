/**
 * Machine-readable skill manifest loader (P4).
 * Reads sidecar `<skill>.manifest.json` when available; gracefully falls back to
 * existing Markdown skills. Preserves precedence:
 *   $DSH_HOME/skills > $DSH_HOME/redteam/skills > bundled dsh-purge/skills/redteam
 */
import fs from 'node:fs'
import path from 'node:path'

export function validateSkillManifest(obj) {
  if (!obj || typeof obj !== 'object') return { ok: false, error: 'manifest must be an object' }
  if (!obj.id || typeof obj.id !== 'string') return { ok: false, error: 'manifest.id is required' }
  if (!obj.version || typeof obj.version !== 'string') return { ok: false, error: 'manifest.version is required' }
  return {
    ok: true,
    manifest: {
      id: obj.id,
      version: obj.version,
      capabilities: Array.isArray(obj.capabilities) ? obj.capabilities : [],
      requires: {
        tools: Array.isArray(obj.requires?.tools) ? obj.requires.tools : [],
        env_refs: Array.isArray(obj.requires?.env_refs) ? obj.requires.env_refs : [],
        lanes: Array.isArray(obj.requires?.lanes) ? obj.requires.lanes : [],
      },
      adapters: Array.isArray(obj.adapters) ? obj.adapters : [],
      inputs: obj.inputs && typeof obj.inputs === 'object' ? obj.inputs : {},
      outputs: obj.outputs && typeof obj.outputs === 'object' ? obj.outputs : {},
      verification: Array.isArray(obj.verification) ? obj.verification : [],
    },
  }
}

export function loadSkillManifest(skillMdPath) {
  const dir = path.dirname(skillMdPath)
  const base = path.basename(skillMdPath, path.extname(skillMdPath))
  const candidates = [
    path.join(dir, `${base}.manifest.json`),
    path.join(dir, 'manifest.json'),
  ]
  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'))
      const res = validateSkillManifest(parsed)
      if (res.ok) return { found: true, path: fp, manifest: res.manifest, fallback: false }
      return { found: true, path: fp, manifest: null, fallback: true, error: res.error }
    } catch (err) {
      return { found: true, path: fp, manifest: null, fallback: true, error: err.message }
    }
  }
  return { found: false, path: null, manifest: null, fallback: true }
}

/**
 * Resolve effective skill location honoring DSH precedence.
 */
export function resolveSkillWithPrecedence(skillId, { dshHome, bundledSkillsDir }) {
  const sources = [
    { source: 'user-global', file: path.join(dshHome, 'skills', skillId, 'SKILL.md') },
    { source: 'user-redteam', file: path.join(dshHome, 'redteam', 'skills', `${skillId}.md`) },
    { source: 'bundled', file: path.join(bundledSkillsDir, `${skillId}.md`) },
  ]
  for (const s of sources) {
    if (fs.existsSync(s.file)) {
      const mf = loadSkillManifest(s.file)
      return { id: skillId, source: s.source, file: s.file, ...mf }
    }
  }
  return null
}
