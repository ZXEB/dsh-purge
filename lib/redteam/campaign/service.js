/**
 * Host-plane singleton Runtime v2 service (`ctx.redteamRuntime`).
 * - `getStoreIfExists()` for read-only UI queries (never creates phantom engagements!)
 * - `discoverAndRecoverAll()` scans all engagements on disk at startup
 * - `close()` shuts down active schedulers & cancels in-flight runs BEFORE closing SQLite handles
 * - Built-in default `onTaskSucceeded` intel loopback handler wired via durable outbox
 */
import fs from 'node:fs'
import path from 'node:path'
import { GlobalRuntimeStore, RuntimeStore } from './store.js'
import { CampaignScheduler } from './scheduler.js'
import { validateAndCompilePlan } from './planner.js'
import { deriveLoopbackTasks } from './templates.js'
import { AdapterRouter } from '../execution/router.js'
import { FixtureAdapter } from '../execution/adapters/fixture.js'
import { maxAgentsOf, runtimeModeOf, runtimeModeSourceOf, saveRuntimeMode } from '../settings.js'

export class RuntimeService {
  constructor(redteamRoot, options = {}) {
    this.root = path.resolve(redteamRoot)
    this.globalStore = new GlobalRuntimeStore(this.root)
    this.stores = new Map()
    this.schedulers = new Map()
    this.router = options.router || new AdapterRouter()
    if (!options.skipDefaultFixture && !this.router.get('fixture')) {
      this.router.register(new FixtureAdapter())
    }
    this.env = options.env || process.env
    this.leaseTtlMs = options.leaseTtlMs || 30_000
    this.onTaskSucceeded = options.onTaskSucceeded !== undefined
      ? options.onTaskSucceeded
      : ({ campaignId, task, result, store }) => {
          if (!task) return
          const followUps = deriveLoopbackTasks({
            engagementId: store.engagementId,
            sourceTaskKey: task.task_key,
            observations: result.observations || [],
            lane: task.lane,
          })
          if (followUps.length > 0) store.appendTasks(campaignId, followUps)
        }
  }

  async close() {
    await Promise.allSettled([...this.schedulers.values()].map((s) => s.shutdown()))
    this.schedulers.clear()
    for (const store of this.stores.values()) store.close()
    this.stores.clear()
    this.globalStore.close()
  }

  closeSync() {
    for (const store of this.stores.values()) store.close()
    this.stores.clear()
    this.globalStore.close()
  }

  runtimeMode() {
    return runtimeModeOf(this.root, this.env)
  }

  runtimeModeSource() {
    return runtimeModeSourceOf(this.root, this.env)
  }

  setRuntimeMode(mode) {
    return saveRuntimeMode(this.root, mode)
  }

  engagementDirOf(engagementId) {
    const safe = String(engagementId || '').trim()
    if (!safe || safe.includes('..') || /[\\/]/.test(safe)) {
      throw new Error(`Invalid engagementId: ${engagementId}`)
    }
    return path.join(this.root, 'engagements', safe)
  }

  /**
   * Read-only lookup: NEVER creates directories or runtime.db files.
   */
  getStoreIfExists(engagementId) {
    const key = String(engagementId || '').trim()
    if (!key || key.includes('..') || /[\\/]/.test(key)) return null
    if (this.stores.has(key)) return this.stores.get(key)
    const dir = path.join(this.root, 'engagements', key)
    const dbPath = path.join(dir, 'runtime.db')
    if (!fs.existsSync(dbPath)) return null
    try {
      const store = new RuntimeStore(key, dir, { readOnly: true })
      return store
    } catch {
      return null
    }
  }

  storeOf(engagementId) {
    const key = String(engagementId)
    if (!this.stores.has(key)) {
      this.stores.set(key, new RuntimeStore(key, this.engagementDirOf(key)))
    }
    return this.stores.get(key)
  }

  schedulerOf(engagementId) {
    const key = String(engagementId)
    if (!this.schedulers.has(key)) {
      const store = this.storeOf(key)
      this.schedulers.set(key, new CampaignScheduler({
        store,
        router: this.router,
        engagementDir: this.engagementDirOf(key),
        getRuntimeMode: () => this.runtimeMode(),
        getExecutionLimit: () => maxAgentsOf(this.root, this.env),
        leaseTtlMs: this.leaseTtlMs,
        onTaskSucceeded: this.onTaskSucceeded,
      }))
    }
    return this.schedulers.get(key)
  }

  bindSession(rootSessionId, engagementId, boundBySessionId = null) {
    return this.globalStore.bindSession(rootSessionId, engagementId, boundBySessionId)
  }

  getBinding(rootSessionId) {
    return this.globalStore.getBinding(rootSessionId)
  }

  listBindings() {
    return this.globalStore.listBindings()
  }

  listAdapters() {
    const health = new Map(this.globalStore.listAdapterHealth().map((h) => [h.adapter_id, h]))
    return this.router.list().map((a) => ({
      ...a,
      persisted_health: health.get(a.id) || null,
    }))
  }

  async preflightAdapter(adapterId, context = {}) {
    const adapter = this.router.get(adapterId)
    if (!adapter) {
      this.globalStore.saveAdapterHealth(adapterId, { ok: false, detail: { error: 'not-registered' } })
      return { ok: false, adapter: adapterId, error: 'adapter-unavailable' }
    }
    const desc = adapter.describe()
    const res = await adapter.preflight(context)
    this.globalStore.saveAdapterHealth(desc.id, {
      version: desc.version,
      ok: Boolean(res?.ok),
      lanes: desc.lanes,
      capabilities: desc.capabilities,
      detail: res || {},
    })
    return res
  }

  planCampaign({ engagementId, name, tasks, mode = null, scope_seeds = null }) {
    const effectiveMode = mode || (this.runtimeMode() === 'off' ? 'shadow' : this.runtimeMode())
    const compiled = validateAndCompilePlan({ engagementId, name, tasks, mode: effectiveMode, scope_seeds })
    return this.storeOf(engagementId).createCampaign(compiled)
  }

  budgetOf(engagementId, { activeSubagents = 0 } = {}) {
    const maxAgents = maxAgentsOf(this.root, this.env)
    let activeLeases = 0
    if (engagementId) {
      const existing = this.stores.get(String(engagementId))
      if (existing) {
        activeLeases = existing.activeLeaseCount()
      } else {
        const ro = this.getStoreIfExists(engagementId)
        if (ro) {
          try { activeLeases = ro.activeLeaseCount() } finally { ro.close() }
        }
      }
    }
    return {
      engagement_id: engagementId || null,
      runtime_mode: this.runtimeMode(),
      subagent_slots: { active: activeSubagents, limit: maxAgents, remaining: Math.max(0, maxAgents - activeSubagents) },
      execution_leases: { active: activeLeases, limit: maxAgents, remaining: Math.max(0, maxAgents - activeLeases) },
      summary: { total_active: activeSubagents + activeLeases, per_pool_limit: maxAgents },
    }
  }

  /**
   * Discover every engagement runtime.db on disk and recover stale/orphaned runs.
   */
  discoverAndRecoverAll(opts = { forceAllActive: true }) {
    const engRoot = path.join(this.root, 'engagements')
    const results = {}
    if (!fs.existsSync(engRoot)) return results
    for (const entry of fs.readdirSync(engRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dbPath = path.join(engRoot, entry.name, 'runtime.db')
      if (!fs.existsSync(dbPath)) continue
      try {
        results[entry.name] = this.storeOf(entry.name).recoverOnStartup(new Date(), opts)
      } catch (err) {
        results[entry.name] = { error: err.message }
      }
    }
    return results
  }

  recoverAll(opts = {}) {
    return this.discoverAndRecoverAll(opts)
  }
}
