/**
 * Single shared session-to-engagement binding resolver for both legacy
 * `redteam_*` tools and new `redteam_campaign_*` tools.
 *
 * Writes go to both the process-local map and Host `ctx.redteamRuntime`
 * (`runtime-global.db` `session_binding` table) when available.
 * Never silently falls back to global `activeEngagementId()` if any other
 * session holds a binding to it.
 */
export function sessionInfoOf(exec) {
  const agent = exec && exec.agent
  const session = agent && agent.session
  if (session === undefined || session === null) return {}
  const id = session.id === undefined ? undefined : String(session.id)
  let parentId
  try {
    const header = session.header
    parentId = header && header.parentSession !== undefined && header.parentSession !== null
      ? String(header.parentSession)
      : undefined
  } catch {
    parentId = undefined
  }
  return { id, parentId, session }
}

export function resolveRootSession(session) {
  const chain = []
  let cur = session
  let guard = 0
  while (cur !== undefined && cur !== null && guard < 64) {
    const info = sessionInfoOf({ agent: { session: cur } })
    if (info.id === undefined) break
    chain.push(info.id)
    if (info.parentId === undefined || info.parentId === '') break
    let parent
    try {
      const store = cur.store
      parent = store && typeof store.get === 'function' ? store.get(info.parentId) : undefined
    } catch {
      parent = undefined
    }
    if (parent === undefined || parent === null) {
      return { rootId: info.parentId, chain: chain.concat([info.parentId]) }
    }
    cur = parent
    guard += 1
  }
  return { rootId: chain.length > 0 ? chain[chain.length - 1] : undefined, chain }
}

export function bindingKeyOf(exec) {
  const info = sessionInfoOf(exec)
  if (info.id === undefined) return { rootId: undefined, sessionId: undefined, chain: [] }
  const resolved = resolveRootSession(info.session)
  const rootId = resolved.rootId === undefined ? info.id : resolved.rootId
  return { rootId, sessionId: info.id, chain: resolved.chain }
}

export function bindKeysOf(exec) {
  const { rootId, sessionId, chain } = bindingKeyOf(exec)
  return Array.from(new Set([rootId, sessionId, ...chain].filter(Boolean)))
}

export function getBoundEngagement(keys, memoryBindings, runtime) {
  for (const key of keys) {
    const mem = memoryBindings && memoryBindings.get ? memoryBindings.get(key) : undefined
    if (typeof mem === 'string' && mem.length > 0) return mem
    if (runtime && typeof runtime.getBinding === 'function') {
      const persisted = runtime.getBinding(key)
      if (persisted && typeof persisted.engagement_id === 'string' && persisted.engagement_id.length > 0) {
        if (memoryBindings && memoryBindings.set) memoryBindings.set(key, persisted.engagement_id)
        return persisted.engagement_id
      }
    }
  }
  return null
}

export function recordSessionBinding({ exec, engagementId, memoryBindings, runtime }) {
  const { rootId, sessionId } = bindingKeyOf(exec)
  const keys = bindKeysOf(exec)
  for (const key of keys) {
    if (memoryBindings && memoryBindings.set) memoryBindings.set(key, engagementId)
  }
  if (runtime && typeof runtime.bindSession === 'function') {
    const primary = rootId || sessionId
    if (primary) runtime.bindSession(primary, engagementId, sessionId || primary)
    for (const key of keys) {
      if (key !== primary) runtime.bindSession(key, engagementId, sessionId || primary)
    }
  }
  return keys
}

export function bindingViewOf(exec, memoryBindings, runtime) {
  const info = sessionInfoOf(exec)
  const { rootId, chain } = bindingKeyOf(exec)
  const keys = bindKeysOf(exec)
  return {
    session_id: info.id ?? null,
    parent_session: info.parentId ?? null,
    root_session: rootId ?? null,
    session_chain: chain,
    is_subagent: info.parentId !== undefined,
    bound_engagement: getBoundEngagement(keys, memoryBindings, runtime),
  }
}

export function resolveSharedEngagement({ store, runtime, memoryBindings, exec, explicit, allowGlobalFallback = true }) {
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  const keys = bindKeysOf(exec)
  const bound = getBoundEngagement(keys, memoryBindings, runtime)
  if (bound) return bound

  if (!allowGlobalFallback) {
    throw new Error('本会话尚未绑定靶标：请先调用 redteam_engagement_open 或 redteam_session_bind（或显式传入 engagement）')
  }

  if (store && typeof store.activeEngagementId === 'function') {
    const active = store.activeEngagementId()
    if (active !== undefined && active !== null && active !== '') {
      const memHolder = memoryBindings
        ? Array.from(memoryBindings.entries()).find(([k, v]) => v === active && !keys.includes(k))
        : undefined
      const dbHolder = runtime && typeof runtime.listBindings === 'function'
        ? runtime.listBindings().find((row) => row.engagement_id === active && !keys.includes(row.root_session_id))
        : undefined
      if (memHolder !== undefined || dbHolder !== undefined) {
        throw new Error(
          '本会话尚未绑定靶标，而全局「当前靶标」' + active + ' 已被另一个会话占用；'
          + '为避免多会话串写同一个靶标库，请显式绑定：redteam_engagement_open（新建/打开）'
          + ' 或 redteam_session_bind（绑定到已有靶标）。',
        )
      }
      if (keys.length > 0) {
        recordSessionBinding({ exec, engagementId: active, memoryBindings, runtime })
      }
      return active
    }
  }

  const list = store && typeof store.listEngagements === 'function' ? store.listEngagements() : []
  if (list.length === 1) {
    if (keys.length > 0) {
      recordSessionBinding({ exec, engagementId: list[0].id, memoryBindings, runtime })
    }
    return list[0].id
  }
  throw new Error('尚未绑定靶标：请先调用 redteam_engagement_open 传入靶标单位名称')
}
