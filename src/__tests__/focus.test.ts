import { assert, test } from 'orca/testing'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadDatabaseSync } from '../agy-sqlite'
import { createChatReader } from '../active-chat'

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
