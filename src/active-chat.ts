import path from 'node:path'
import { existsSync } from 'node:fs'
import { loadDatabaseSync } from './agy-sqlite'

// Orca 1.4.309 persists individual workspace parts ahead of the full session document.
// Only read the focused group and provider identifiers. Unknown layouts fall back to recency.
type Database = InstanceType<NonNullable<ReturnType<typeof loadDatabaseSync>>>

function connect(profile: Database, domain: Database) {
  const profileVersion = profile.prepare('PRAGMA data_version')
  const domainVersion = domain.prepare('PRAGMA data_version')
  const query = profile.prepare("SELECT payload FROM profile_state_document_parts WHERE domain='workspaceSession' AND part_key=?")
  const part = (...keys: string[]) => JSON.parse(String(query.get(JSON.stringify(keys))?.payload ?? 'null'))
  const lookup = domain.prepare(`
          SELECT json_extract(record_json, '$.provider') AS provider,
                 json_extract(record_json, '$.providerHandleChain[#-1].handle.threadId') AS thread,
                 json_extract(record_json, '$.providerHandleChain[#-1].handle.nativeId') AS native
          FROM agent_session_tabs JOIN agent_session_records USING(session_id)
          WHERE tab_id=? AND json_extract(record_json, '$.location.workspaceId')=?
        `)
  const titles = domain.prepare(`
    SELECT tab_id FROM agent_session_tabs JOIN agent_session_records USING(session_id)
    WHERE json_extract(record_json, '$.location.workspaceId')=?
      AND json_extract(record_json, '$.conversationName')=? LIMIT 2
  `)
  let workspace = ''
  let layoutRevision: unknown
  let sessionRevision: unknown
  let tab: string | undefined
  const mappings = new Map<string, string>()

  function read(id: string): string | null {
    // data_version is comparable only across reads on the same connection.
    const layout = profileVersion.get()?.data_version
    if (workspace !== id || layout !== layoutRevision) {
      if (workspace !== id) mappings.clear()
      workspace = id
      layoutRevision = layout
      tab = undefined
      if (part('activeWorktreeId') === id) {
        const group = part('activeGroupIdByWorktree', id)
        const groups: { id: string; activeTabId: string }[] = part('tabGroups', id)
        tab = groups?.find(g => g.id === group)?.activeTabId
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
    const row = lookup.get(tab, id)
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
  return { read, match, close() { try { profile.close() } finally { domain.close() } } }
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
  function match(id: string, title: string) {
    try { return connection?.match(id, title) ?? null } catch { return null }
  }
  return { read, match, close }
}
