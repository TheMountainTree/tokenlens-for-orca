import { assert, test } from 'orca/testing'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadDatabaseSync } from '../agy-sqlite'
import { createChatReader } from '../active-chat'
import { extractTabTitle } from '../uia'

test('follows the selected group from Codex to idle AGY and back without transcript updates', () => {
  const Database = loadDatabaseSync()
  if (!Database) throw new Error('SQLite required for focus test')
  const root = mkdtempSync(join(tmpdir(), 'tokenlens-focus-'))
  const profile = join(root, 'profiles', 'local-default')
  mkdirSync(profile, { recursive: true })
  const db = new Database(join(profile, 'profile-state.db'))
  const domain = new Database(join(root, 'agent-session-domain.db'))
  const reader = createChatReader([root])
  try {
    db.exec(`CREATE TABLE profile_state_document_parts(domain, part_key PRIMARY KEY, payload);
      INSERT INTO profile_state_document_parts VALUES
      ('workspaceSession','["activeWorktreeId"]','"ws"'),
      ('workspaceSession','["activeGroupIdByWorktree","ws"]','"group"');`)
    domain.exec(`CREATE TABLE agent_session_tabs(tab_id, session_id);
      CREATE TABLE agent_session_records(session_id, record_json);
      INSERT INTO agent_session_tabs VALUES ('structured-agent-session-a',1),('structured-agent-session-b',2);
      INSERT INTO agent_session_records VALUES
      (1,'{"location":{"workspaceId":"ws"},"provider":"codex","providerHandleChain":[{"handle":{"threadId":"one"}}]}'),
      (2,'{"location":{"workspaceId":"ws"},"provider":"antigravity","providerHandleChain":[{"handle":{"nativeId":"two"}}]}');`)
    for (const key of ['a', 'b', 'a']) {
      db.exec(`INSERT OR REPLACE INTO profile_state_document_parts VALUES
        ('workspaceSession','["tabGroups","ws"]','[{"id":"other"},{"id":"group","activeTabId":"structured-agent-session-${key}"}]');`)
      assert.equal(reader.read('ws'), key === 'a' ? 'codex:one' : 'antigravity:two')
      assert.equal(reader.read('ws'), key === 'a' ? 'codex:one' : 'antigravity:two')
    }
    domain.exec("UPDATE agent_session_records SET record_json=json_set(record_json,'$.conversationName','Chat') WHERE session_id=1")
    assert.equal(reader.match('ws', 'Chat'), 'codex:one')
    assert.equal(reader.match('elsewhere', 'Chat'), null)
    domain.exec("UPDATE agent_session_records SET record_json=json_set(record_json,'$.conversationName','Chat')")
    assert.equal(reader.match('ws', 'Chat'), null)
    domain.exec("UPDATE agent_session_records SET record_json=replace(record_json,'one','new') WHERE session_id=1")
    assert.equal(reader.read('ws'), 'codex:new')
    assert.equal(reader.read('elsewhere'), null)
    assert.equal(reader.read('ws'), 'codex:new')
  } finally {
    reader.close()
    db.close()
    domain.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('follows Bot folder workspaces via unifiedTabs.lastFocusedAt and bots doc fallback when activeTabId is null', () => {
  const Database = loadDatabaseSync()
  if (!Database) throw new Error('SQLite required for focus test')
  const root = mkdtempSync(join(tmpdir(), 'tokenlens-bot-focus-'))
  const profile = join(root, 'profiles', 'local-default')
  mkdirSync(profile, { recursive: true })
  const db = new Database(join(profile, 'profile-state.db'))
  const domain = new Database(join(root, 'agent-session-domain.db'))
  const reader = createChatReader([root])
  const wsId = 'folder:bot-folder-1'
  try {
    db.exec(`CREATE TABLE profile_state_document_parts(domain, part_key PRIMARY KEY, payload);
      CREATE TABLE profile_state_documents(domain PRIMARY KEY, payload);
      INSERT INTO profile_state_document_parts VALUES
      ('workspaceSession','["activeWorktreeId"]','"${wsId}"'),
      ('workspaceSession','["activeGroupIdByWorktree","${wsId}"]','"group-side"'),
      ('workspaceSession','["tabGroups","${wsId}"]','[{"id":"headless-terminals:${wsId}","activeTabId":null},{"id":"group-side","activeTabId":null}]');
      INSERT INTO profile_state_documents VALUES
      ('bots','[{"folderWorkspaceId":"bot-folder-1","chatSessionId":"sess-home"}]');`)
    domain.exec(`CREATE TABLE agent_session_tabs(tab_id, session_id);
      CREATE TABLE agent_session_records(session_id, record_json);
      INSERT INTO agent_session_tabs VALUES
      ('structured-agent-session-sess-home','sess-home'),
      ('structured-agent-session-sess-master','sess-master');
      INSERT INTO agent_session_records VALUES
      ('sess-home','{"location":{"workspaceId":"${wsId}"},"provider":"antigravity","conversationName":"Home","providerHandleChain":[{"handle":{"nativeId":"agy-home-native"}}]}'),
      ('sess-master','{"location":{"workspaceId":"${wsId}"},"provider":"codex","conversationName":"Master","providerHandleChain":[{"handle":{"threadId":"cdx-master-thread"}}]}');`)

    // Before unifiedTabs exists, falls back to bots.chatSessionId
    assert.equal(reader.read(wsId), 'antigravity:agy-home-native')
    assert.equal(reader.activeWorkspace(), wsId)

    // With unifiedTabs, follows highest lastFocusedAt (Master then Home)
    db.exec(`INSERT OR REPLACE INTO profile_state_document_parts VALUES
      ('workspaceSession','["unifiedTabs","${wsId}"]','[{"id":"structured-agent-session-sess-home","lastFocusedAt":100},{"id":"structured-agent-session-sess-master","lastFocusedAt":200}]');`)
    assert.equal(reader.read(wsId), 'codex:cdx-master-thread')

    db.exec(`INSERT OR REPLACE INTO profile_state_document_parts VALUES
      ('workspaceSession','["unifiedTabs","${wsId}"]','[{"id":"structured-agent-session-sess-home","lastFocusedAt":300},{"id":"structured-agent-session-sess-master","lastFocusedAt":200}]');`)
    assert.equal(reader.read(wsId), 'antigravity:agy-home-native')

    // Match Bot titles extracted from UIA accessible names
    assert.equal(
      reader.match(wsId, extractTabTitle("Home, Home: the bot's main chat. Its memory, automations and requests from others land here.")),
      'antigravity:agy-home-native'
    )
    assert.equal(
      reader.match(wsId, extractTabTitle('Master, Side chat: a separate topic with this bot.')),
      'codex:cdx-master-thread'
    )
    assert.equal(
      extractTabTitle('Laptop Passkey Connection Errors Close tab Laptop Passkey Connection Errors'),
      'Laptop Passkey Connection Errors'
    )
  } finally {
    reader.close()
    db.close()
    domain.close()
    rmSync(root, { recursive: true, force: true })
  }
})
