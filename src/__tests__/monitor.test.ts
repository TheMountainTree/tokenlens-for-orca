import { assert, test } from 'orca/testing'
import { buildOverviewSnapshot, buildPowertoolsSnapshot } from '../aggregator'
import { parseAntigravityTranscript, parseCodexRollout } from '../parsers'
import { QuotaFetcher } from '../quotas'

const now = new Date(2026, 0, 8, 12).getTime()

function codex(id: string, parent?: string) {
  const spawn = { parent_thread_id: parent, agent_nickname: 'Explorer', depth: 1 }
  const rows = [
    { type: 'session_meta', payload: { id, source: parent ? { subagent: { thread_spawn: spawn } } : 'cli' } },
    { type: 'event_msg', timestamp: new Date(now).toISOString(), payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: 1020 },
      last_token_usage: { input_tokens: 1000, cached_input_tokens: 750, output_tokens: 20 }
    } } }
  ]
  return parseCodexRollout(rows.map(x => JSON.stringify(x)).join('\n'), {
    fallbackSessionId: id, sourceFilePath: 'fixture.jsonl', mtimeMs: now
  }).record!
}

test('Codex child appears only on its own parent, without double counting usage', async () => {
  const records = [codex('root'), codex('child', 'root'), codex('other', 'elsewhere')]
  const quotas = await new QuotaFetcher({ runner: async () => null }).getQuotas(null)
  const snapshot = buildPowertoolsSnapshot({
    records, quotas, nowMs: now, selectedSessionKey: 'codex:root', scope: 'all', agentFilter: 'all',
    hostContext: { focusedWorkspace: null, workspaces: [], liveAgents: [], historySessions: [] },
    settings: { currency: 'USD', usdToCnyRate: 7, contextWarnPercent: 70, contextDangerPercent: 85,
      kvDropThresholdPercent: 25, showStatusBarQuota: true }
  })
  const children = snapshot.activeSession!.subagents
  assert.equal(children.length, 1)
  assert.equal(children[0].name, 'Explorer')
  assert.equal(children[0].summary!.latestKvHitPercent, 75)
  assert.equal(children[0].turns.length, 1)
  assert.equal(snapshot.overview.daily42d[41].requests, 3)
})

test('AGY links parallel creation receipts and ignores incidental IDs', () => {
  const ids = ['11111111', '22222222', '33333333'].map(n => n + '-1234-1234-1234-123456789abc')
  const lines = [
    { type: 'PLANNER_RESPONSE', input_tokens: 800, output_tokens: 20,
      tool_calls: [{ name: 'invoke_subagent' }, { name: 'invoke_subagent' }] },
    { type: 'GENERIC', content: JSON.stringify({ conversationId: ids[2] }) },
    ...ids.slice(0, 2).map(conversationId => ({ type: 'GENERIC',
      content: 'Created the following subagent:\n' + JSON.stringify({ conversationId }) }))
  ].map((row, step_index) => JSON.stringify({ ...row, step_index, status: 'DONE',
    created_at: new Date(now + step_index * 2000).toISOString() }))
  const record = parseAntigravityTranscript(lines.join('\n'), {
    sessionId: 'main', sourceFilePath: 'fixture.jsonl', mtimeMs: now
  })
  assert.deepEqual(record!.childKeys, ids.slice(0, 2).map(id => 'antigravity:' + id))
})

test('42 local days span a year boundary, zero-fill gaps and preserve the seven-day chart', () => {
  const record = codex('sample')
  const first = new Date(2025, 10, 28).getTime()
  const turns = [first - 1, first, now].map(timestampMs => ({ ...record.turns[0], timestampMs }))
  const result = buildOverviewSnapshot([{ ...record, turns }], now)
  assert.equal(result.daily42d.length, 42)
  assert.equal(result.daily42d[0].dateKey, '2025-11-28')
  assert.equal(result.daily42d[0].requests, 1)
  assert.equal(result.daily42d[1].requests, 0)
  assert.equal(result.daily42d[41].dateKey, '2026-01-08')
  assert.deepEqual(result.daily7d, result.daily42d.slice(-7))
})
