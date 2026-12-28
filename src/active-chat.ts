import path from 'node:path'
import { existsSync } from 'node:fs'
import { loadDatabaseSync } from './agy-sqlite'

// Orca 1.4.309 persists individual workspace parts ahead of the full session document.
// Only read the focused group and provider identifiers. Unknown layouts fall back to recency.
type Database = InstanceType<NonNullable<ReturnType<typeof loadDatabaseSync>>>

function connect(profile: Database, domain: Database) {
  try { profile.exec('PRAGMA busy_timeout=100;') } catch { /* ignore on strict read-only */ }
  try { domain.exec('PRAGMA busy_timeout=100;') } catch { /* ignore on strict read-only */ }
  const profileVersion = profile.prepare('PRAGMA data_version')
  const domainVersion = domain.prepare('PRAGMA data_version')
  const query = profile.prepare("SELECT payload FROM profile_state_document_parts WHERE domain='workspaceSession' AND part_key=?")
  let docQuery: ReturnType<Database['prepare']> | null = null
  try {
    docQuery = profile.prepare('SELECT payload FROM profile_state_documents WHERE domain=?')
  } catch {
    docQuery = null
  }
  const part = (...keys: string[]) => JSON.parse(String(query.get(JSON.stringify(keys))?.payload ?? 'null'))
  const readDoc = (name: string) => {
    if (!docQuery) return null
    try { return JSON.parse(String(docQuery.get(name)?.payload ?? 'null')) } catch { return null }
  }
  const lookup = domain.prepare(`
          SELECT json_extract(record_json, '$.provider') AS provider,
                 json_extract(record_json, '$.providerHandleChain[#-1].handle.threadId') AS thread,
                 json_extract(record_json, '$.providerHandleChain[#-1].handle.nativeId') AS native
          FROM agent_session_tabs JOIN agent_session_records USING(session_id)
          WHERE tab_id=? AND json_extract(record_json, '$.location.workspaceId')=?
        `)
  const lookupBySession = domain.prepare(`
          SELECT json_extract(record_json, '$.provider') AS provider,
                 json_extract(record_json, '$.providerHandleChain[#-1].handle.threadId') AS thread,
                 json_extract(record_json, '$.providerHandleChain[#-1].handle.nativeId') AS native
          FROM agent_session_records
          WHERE session_id=? AND json_extract(record_json, '$.location.workspaceId')=?
        `)
  const titles = domain.prepare(`
    SELECT tab_id FROM agent_session_tabs JOIN agent_session_records USING(session_id)
    WHERE json_extract(record_json, '$.location.workspaceId')=?
      AND json_extract(record_json, '$.conversationName')=? LIMIT 2
  `)
  let workspace = ''
  let layoutRevision: unknown
  let activeWsRevision: unknown
  let cachedActiveWorkspace: string | null = null
  let sessionRevision: unknown
  let tab: string | undefined
  const mappings = new Map<string, string>()

  function resolveTabForWorkspace(id: string): string | undefined {
    const group = part('activeGroupIdByWorktree', id)
    const groups: { id: string; activeTabId?: string | null }[] | null = part('tabGroups', id)
    const activeTabId = groups?.find(g => g.id === group)?.activeTabId
    if (typeof activeTabId === 'string' && activeTabId) return activeTabId

    // Bot workspaces (e.g. MainBot) persist activeTabId: null in tabGroups while
    // updating unifiedTabs[*].lastFocusedAt on every tab switch.
    const unified: { id?: string; lastFocusedAt?: number }[] | null = part('unifiedTabs', id)
    if (Array.isArray(unified) && unified.length > 0) {
      let bestId: string | undefined
      let bestAt = -Infinity
      for (const item of unified) {
        if (typeof item?.id !== 'string' || !item.id) continue
        const at = typeof item.lastFocusedAt === 'number' && Number.isFinite(item.lastFocusedAt) ? item.lastFocusedAt : -1
        if (at > bestAt) {
          bestAt = at
          bestId = item.id
        }
      }
      if (bestId) return bestId
    }

    // Last resort for bot folder workspaces before any unifiedTabs focus timestamp exists.
    if (id.startsWith('folder:')) {
      const folderId = id.slice('folder:'.length)
      const bots: { folderWorkspaceId?: string; chatSessionId?: string }[] | null = readDoc('bots')
      const bot = Array.isArray(bots) ? bots.find(b => b?.folderWorkspaceId === folderId) : undefined
      if (typeof bot?.chatSessionId === 'string' && bot.chatSessionId) {
        return 'structured-agent-session-' + bot.chatSessionId
      }
    }
    return undefined
  }

  function activeWorkspace(): string | null {
    const layout = profileVersion.get()?.data_version
    if (layout !== activeWsRevision) {
      activeWsRevision = layout
      const raw = part('activeWorktreeId')
      cachedActiveWorkspace = typeof raw === 'string' && raw ? raw : null
    }
    return cachedActiveWorkspace
  }

  function read(id: string): string | null {
    // data_version is comparable only across reads on the same connection.
    const layout = profileVersion.get()?.data_version
    if (workspace !== id || layout !== layoutRevision) {
      if (workspace !== id) mappings.clear()
      workspace = id
      layoutRevision = layout
      tab = undefined
      activeWsRevision = layout
      const activeWs = part('activeWorktreeId')
      cachedActiveWorkspace = typeof activeWs === 'string' && activeWs ? activeWs : null
      if (cachedActiveWorkspace === id) {
        tab = resolveTabForWorkspace(id)
      }
    }
    if (!tab?.startsWith('structured-agent-session-')) return null
    const revision = domainVersion.get()?.data_version
    if (sessionRevision !== revision) {
      mappings.clear()
      sessionRevision = revision
    }
    const cached = mappings.get(tab)
    if (cached !== undefined) return cached || null
    const sessionId = tab.slice('structured-agent-session-'.length)
    const row = lookup.get(tab, id) ?? (sessionId ? lookupBySession.get(sessionId, id) : undefined)
    let key = ''
    if (row?.provider === 'dsh' && row.native) key = 'dsh:' + row.native
    if (row?.provider === 'codex' && row.thread) key = 'codex:' + row.thread
    if (row?.provider === 'antigravity' && row.native) key = 'antigravity:' + row.native
    mappings.set(tab, key)
    return key || null
  }

  function match(id: string, title: string): string | null {
    const rows = titles.all(id, title)
    if (rows.length !== 1) return null
    const row = lookup.get(rows[0].tab_id, id)
    if (row?.provider === 'dsh' && row.native) return 'dsh:' + row.native
    if (row?.provider === 'codex' && row.thread) return 'codex:' + row.thread
    if (row?.provider === 'antigravity' && row.native) return 'antigravity:' + row.native
    return null
  }
  return { read, match, activeWorkspace, close() { try { profile.close() } finally { domain.close() } } }
}

export function createChatReader(dirs: string[]) {
  let connection: ReturnType<typeof connect> | undefined
  let retryAt = 0
  function close() {
    const old = connection
    connection = undefined
    old?.close()
  }
  function read(workspace: string | null | undefined): string | null {
    if (!workspace || Date.now() < retryAt) return null
    const DatabaseSync = loadDatabaseSync()
    if (!DatabaseSync) return null
    if (!connection) {
      for (const dir of dirs) {
        const profile = path.join(dir, 'profiles', 'local-default', 'profile-state.db')
        const sessions = path.join(dir, 'agent-session-domain.db')
        if (!existsSync(profile) || !existsSync(sessions)) continue
        let db: Database | undefined
        let domain: Database | undefined
        try {
          db = new DatabaseSync(profile, { readOnly: true })
          domain = new DatabaseSync(sessions, { readOnly: true })
          connection = connect(db, domain)
          break
        } catch {
          db?.close()
          domain?.close()
        }
      }
    }
    try {
      if (connection) return connection.read(workspace)
    } catch {
      close()
    }
    retryAt = Date.now() + 2000
    return null
  }
  function activeWorkspace(): string | null {
    if (Date.now() < retryAt) return null
    try {
      return connection?.activeWorkspace() ?? null
    } catch {
      close()
      retryAt = Date.now() + 2000
      return null
    }
  }
  function match(id: string, title: string) {
    try { return connection?.match(id, title) ?? null } catch { return null }
  }
  return { read, match, activeWorkspace, close }
}
