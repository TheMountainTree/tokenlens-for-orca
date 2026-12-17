import { assert, test } from 'orca/testing'
import { parseDsh, exportSessionMarkdown } from '../parsers'
import { buildOverviewSnapshot } from '../aggregator'
import { readDsh } from '../dsh'
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('DSH v4 reads concatenated frames and isolates cached usage from Codex', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-test-'))
  const file = join(root, 'session.v4.jsonl.zstd')
  const z = process.getBuiltinModule!('node:zlib') as { zstdCompressSync(data: Buffer): Buffer }
  const t = Date.now() - 5000
  const rows = [
    { type: 'session', id: 'test', cwd: 'D:/demo', createdAt: t },
    { type: 'step/start', time: t },
    { type: 'request/context', data: { model: 'deepseek-flash', contextWindow: 10000 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }] } },
    { type: 'assistant/message', seq: 4, time: t + 1500, data: {
      message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'reply' }] },
      stream: [{ time0: t + 450, texts: ["", "hello"], dt: [50] }], usage: { inputTokens: 200, cacheReadTokens: 800, outputTokens: 100 }
    } }
  ]
  try {
    const fd = openSync(file, 'w')
    try {
      for (const row of rows) {
        const frame = z.zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n'))
        writeSync(fd, frame, 0, frame.length)
      }
    } finally { closeSync(fd) }
    const raw = readDsh(file)
    const r = parseDsh(raw, file, 'fallback', t)!
    assert.equal(r.sessionKey, 'dsh:test')
    assert.equal(r.contextPercent, 10)
    assert.equal(r.latestKvHitPercent, 80)
    assert.equal(r.latestTps, 100)
    assert.equal(r.latestTtftMs, 500)
    const day = buildOverviewSnapshot([r], t + 1500).daily7d[6]
    assert.equal(day.dshTokens, 1100)
    assert.equal(day.codexTokens, 0)
    const md = exportSessionMarkdown(r, raw)
    assert.ok(md.includes('hello') && md.includes('reply') && !md.includes('private'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

import { parseMeter } from '../quotas'

test('Cost Meter exposes only dated balance and latest daily totals', () => {
  const reference = { total: 10, currency: 'CNY', at: 1700000000000 }
  const raw = JSON.stringify({ config: { private: true }, balanceRef: { ...reference, extra: true },
    days: { '2026-01-02': { calls: 3, cost: 1, costCny: 7, sessions: {} }, '2026-01-01': { calls: 1, cost: 0 } } })
  assert.deepEqual(parseMeter(raw), { reference, day: { date: '2026-01-02', calls: 3, usd: 1, cny: 7 } })
  assert.equal(parseMeter('{}'), undefined)
})

test('DSH handles retries, inherited usage, tool results, delegation and compaction', () => {
  const msg = { type: 'assistant/message', time: 2500, data: {
    usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 300, reasoningTokens: 100 }
  } }
  const events = [
    msg, { type: 'session/end-seed', data: { inherited: true } },
    { type: 'subagent/catalog', data: { childId: 'child' } },
    { type: 'team/member', data: { member: { phase: 'active', id: 'child' } } },
    { type: 'user/message', data: { content: 'A sample question' } },
    { type: 'tool/result', data: { message: { content: [{type: 'text', text: 'sample tool result'}] } } },
    { type: 'step/start', time: 1000 },
    { type: 'assistant/attempt', data: { stream: [
      { time: 1100, chunk: { type: 'text-delta', text: '' } },
      { time: 1500, chunk: { type: 'reasoning-delta', text: 'x' } }
    ] } }, msg
  ]
  const parse = (...tail: object[]) => parseDsh([...events, ...tail].map((row, seq) =>
    JSON.stringify({ seq, ...row })).join('\n'), 'test', 'main', 3000)!
  const r = parse()
  assert.deepEqual(r.childKeys, ['dsh:child'])
  assert.equal(r.turns.length, 1)
  assert.equal(r.turns[0].reasoning, 100)
  assert.equal(r.turns[0].output, 200)
  assert.equal(r.latestTps, 300)
  assert.equal(r.latestTtftMs, 500)
  assert.equal(r.latestKvHitPercent, 90)
  assert.deepEqual(r.contextCategories.map(c => c.key), ['chat', 'tools', 'unknown'])
  const compact = { type: 'compaction/summary', data: { shadowedSeqs: [5] } }
  assert.equal(parse(compact).postCompact, 'pending')
  const next = parse(compact, msg)
  assert.equal(next.compactionCount, 1)
  assert.equal(next.turns[1].flags.compacted, true)
  assert.equal(next.contextCategories.some(c => c.key === 'tools'), false)
})
