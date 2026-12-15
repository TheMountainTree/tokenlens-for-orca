import { assert, describe, test } from 'orca/testing'
import {
  exportSessionMarkdown,
  parseAntigravityTranscript,
  parseAgySteps,
  mergeAgySteps,
  parseCodexRollout
} from '../parsers'

describe('Antigravity transcript parser', () => {
  test('computes uncached+cached context, KV hit rate, branch rewind, compaction, and short-interval cache drop', () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-12T10:00:00Z',
        content: '<USER_REQUEST>\nInspect KV cache\n</USER_REQUEST>\nCommand Working Directory: F:\\AI_Data\\orca_ws'
      }),
      // Turn 1: 100k context, 90% KV hit
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-12T10:00:02Z',
        model: 'gemini-pro-orchestrator-neon',
        input_tokens: 10000,
        cache_read_tokens: 90000,
        output_tokens: 500,
        content: 'First answer'
      }),
      // Superseded step_index 1 should replace previous step 1? Wait: step_index 2 advances normally; test rewind with step_index 2 twice
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-12T10:00:10Z',
        model: 'gemini-pro-orchestrator-neon',
        input_tokens: 5000,
        cache_read_tokens: 10000,
        output_tokens: 100
      }),
      // Rewind back to step_index 2 (supersedes previous step 2)
      // Short interval (60s after turn 1) with massive KV hit drop (90% -> 20%)
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-12T10:01:02Z',
        model: 'gemini-pro-orchestrator-neon',
        input_tokens: 80000,
        cache_read_tokens: 20000,
        output_tokens: 400,
        content: 'Second answer after cache miss'
      }),
      // Turn 3: Heuristic compaction (100k -> 30k, >= 35% and >= 15k drop)
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-12T10:01:30Z',
        model: 'claude-sonnet-4-6',
        input_tokens: 5000,
        cache_read_tokens: 25000,
        output_tokens: 300,
        content: 'Compacted answer'
      })
    ].join('\n')

    const parsed = parseAntigravityTranscript(lines, {
      sessionId: 'conv-abc',
      mtimeMs: Date.parse('2026-12-12T10:01:40Z'),
      sourceFilePath: 'C:/Users/demo/AppData/Roaming/orca/agy-sessions/slot1/brain/conv-abc/.system_generated/logs/transcript.jsonl',
      kvDropThresholdPercent: 25
    })

    assert.ok(parsed)
    assert.equal(parsed.agent, 'antigravity')
    assert.equal(parsed.title, 'Inspect KV cache')
    assert.equal(parsed.cwd, 'F:\\AI_Data\\orca_ws')
    assert.equal(parsed.sourceKindHint, 'orca')
    // Only 3 turns remain after rewind at step_index 2
    assert.equal(parsed.turns.length, 3)

    // Turn 1: 10k + 90k = 100k context, 90% KV hit
    assert.equal(parsed.turns[0].contextUsed, 100_000)
    assert.equal(parsed.turns[0].kvHitPercent, 90)
    assert.equal(parsed.turns[0].flags.cacheDrop, false)

    // Turn 2: 80k + 20k = 100k context, 20% KV hit -> flagged cacheDrop
    assert.equal(parsed.turns[1].contextUsed, 100_000)
    assert.equal(parsed.turns[1].kvHitPercent, 20)
    assert.equal(parsed.turns[1].flags.cacheDrop, true)

    // Turn 3: 5k + 25k = 30k context, model changed & compacted
    assert.equal(parsed.turns[2].contextUsed, 30_000)
    assert.equal(parsed.turns[2].flags.compacted, true)
    assert.equal(parsed.turns[2].flags.modelChanged, true)

    assert.equal(parsed.cacheDropCount, 1)
    assert.equal(parsed.compactionCount, 1)

    const md = exportSessionMarkdown(parsed, lines)
    assert.match(md, /# Inspect KV cache/)
    assert.match(md, /Second answer after cache miss/)
  })
})

describe('Codex rollout parser', () => {
  test('never double counts cached_input_tokens inside input_tokens and detects guardian/context_compacted/TTFT', () => {
    const lines = [
      JSON.stringify({
        timestamp: '2026-12-12T12:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'cdx-session-1',
          cwd: 'F:\\AI_Data\\orca_ws',
          originator: 'Orca'
        }
      }),
      JSON.stringify({
        timestamp: '2026-12-12T12:00:00.100Z',
        type: 'turn_context',
        payload: {
          cwd: 'F:\\AI_Data\\orca_ws',
          model: 'gpt-5-codex'
        }
      }),
      JSON.stringify({
        timestamp: '2026-12-12T12:00:01.000Z',
        type: 'event_msg',
        payload: {
          type: 'task_started',
          model_context_window: 258400
        }
      }),
      JSON.stringify({
        timestamp: '2026-12-12T12:00:01.100Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Optimize KV cache usage' }]
        }
      }),
      JSON.stringify({
        timestamp: '2026-12-12T12:00:06.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 10100 },
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 7500,
              cache_write_input_tokens: 0,
              output_tokens: 150,
              reasoning_output_tokens: 50
            },
            last_usage_includes_reasoning: true,
            model_context_window: 258400
          },
          rate_limits: {
            plan_type: 'plus',
            primary: { used_percent: 12, window_minutes: 300, resets_at: 1797100000 },
            secondary: { used_percent: 4, window_minutes: 10080, resets_at: 1797600000 }
          }
        }
      }),
      // Duplicate token_count heartbeat with identical cumulative total should be deduplicated
      JSON.stringify({
        timestamp: '2026-12-12T12:00:06.500Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 10100 },
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 7500,
              output_tokens: 150,
              reasoning_output_tokens: 50
            }
          }
        }
      }),
      JSON.stringify({
        timestamp: '2026-12-12T12:00:07.000Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          duration_ms: 6000,
          time_to_first_token_ms: 1000
        }
      })
    ].join('\n')

    const { record, rateLimits } = parseCodexRollout(lines, {
      fallbackSessionId: 'fallback',
      mtimeMs: Date.parse('2026-12-12T12:00:08.000Z'),
      sourceFilePath: 'C:/Users/demo/.codex/sessions/2026/12/12/rollout-cdx-session-1.jsonl'
    })

    assert.ok(record)
    assert.equal(record.sessionId, 'cdx-session-1')
    assert.equal(record.isAuxiliary, false)
    assert.equal(record.turns.length, 1)
    assert.equal(record.contextWindow, 258400)
    // Uncached input = 10000 - 7500 = 2500; contextUsed = 10000
    assert.equal(record.turns[0].uncachedInput, 2500)
    assert.equal(record.turns[0].cacheRead, 7500)
    assert.equal(record.turns[0].contextUsed, 10000)
    assert.equal(record.turns[0].kvHitPercent, 75)
    // Output = 150 - 50 = 100 non-reasoning + 50 reasoning = 150 total generated
    assert.equal(record.turns[0].output, 100)
    assert.equal(record.turns[0].reasoning, 50)
    // Stream duration = 6000 - 1000 = 5000ms -> 150 / 5s = 30.0 t/s
    assert.equal(record.turns[0].ttftMs, 1000)
    assert.equal(record.turns[0].tps, 30)

    assert.ok(rateLimits)
    assert.equal(rateLimits.planType, 'plus')
    assert.equal(rateLimits.session?.usedPercent, 12)
  })
})

describe('Used context composition', () => {
  const item = (payload: object) => ({ type: 'response_item', payload })
  const count = (total: number) => ({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 750 }
  } } })
  const parse = (rows: object[]) => parseCodexRollout(rows.map(r => JSON.stringify(r)).join('\n'), {
    fallbackSessionId: 'test', sourceFilePath: 'test.jsonl', mtimeMs: 12345
  }).record!.contextCategories

  test('keeps skills, tools and dialogue separate and excludes late results', () => {
    const rows = [
      item({ type: 'message', role: 'developer', content: [{ text: 'rules here<skills_instructions>catalog</skills_instructions>' }] }),
      item({ type: 'message', role: 'user', content: [{ text: 'hello there' }] }),
      item({ type: 'additional_tools', tools: [{ name: 'search' }] }),
      item({ type: 'function_call', name: 'shell', call_id: 'a', arguments: 'cat SKILL.md' }),
      { type: 'token_usage_record', payload: {} }
    ]
    const result = item({ type: 'function_call_output', call_id: 'a', output: 'x'.repeat(400) })
    const cats = parse([...rows, result, count(1000)])
    assert.deepEqual(cats, parse([...rows, count(1000)]))
    assert.deepEqual(cats.map(c => c.key), ['chat', 'tools', 'skills', 'system', 'unknown'])
    assert.equal(cats.reduce((sum, c) => sum + c.tokens, 0), 1000)
    const next = parse([...rows, result, count(1000), count(2000)])
    assert.equal(next.find(c => c.key === 'skills')!.tokens, cats[2].tokens + 100)
    const reset = parse([...rows, result, count(1000), { type: 'event_msg', payload: { type: 'context_compacted' } }, count(2000)])
    assert.deepEqual(reset.map(c => c.key), ['unknown'])
  })

  test('AGY without SQLite counts previous responses but excludes the latest output', () => {
    const rows = [
      { type: 'USER_INPUT', content: 'hello there' },
      { type: 'SYSTEM_MESSAGE', content: '<skills>my skill</skills>' },
      { type: 'PLANNER_RESPONSE', input_tokens: 40, content: 'earlier reply' },
      { type: 'GENERIC', content: 'some result' },
      { type: 'PLANNER_RESPONSE', input_tokens: 1000, content: 'x'.repeat(8000) }
    ]
    const rec = parseAntigravityTranscript(rows.map((row, step_index) => JSON.stringify({ step_index, ...row })).join('\n'),
      { sessionId: 'agy', sourceFilePath: 'test.jsonl', mtimeMs: 12345 })
    assert.ok(rec)
    assert.deepEqual(rec.contextCategories.map(c => c.key), ['chat', 'tools', 'skills', 'unknown'])
    assert.equal(rec.contextCategories[0].tokens, 6)
  })
})

test('AGY reuses decoded steps when SQLite adds branch and compaction metadata', () => {
  const raw = [1, 2].map(step_index => JSON.stringify({
    type: 'PLANNER_RESPONSE', step_index, input_tokens: 3000, output_tokens: 10
  })).join('\n')
  const options = { sessionId: 'fixture', sourceFilePath: 'fixture.jsonl', mtimeMs: 1000 }
  const steps = parseAgySteps(raw)
  const first = mergeAgySteps(steps, options)
  const updated = { ...options, sqliteData: {
    generations: [], stepTimings: new Map(), compactionSteps: [2],
    workspacePath: 'D:/test', recordedBranch: 'new'
  } }
  const second = mergeAgySteps(steps, updated)
  assert.equal(first?.compactionCount, 0)
  assert.equal(second?.compactionCount, 1)
  assert.equal(second?.branch, 'new')
  assert.deepEqual(second, parseAntigravityTranscript(raw, updated))
})

describe('AGY checkpoint before the next inference', () => {
  const options = { sessionId: 'compact', sourceFilePath: 'fixture.jsonl', mtimeMs: 1000 }
  const first = { type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 80000, output_tokens: 500 }
  const checkpoint = { type: 'CHECKPOINT', status: 'DONE', output_tokens: 2000, input_tokens: 93000 }
  const steps = (...rows: object[]) => parseAgySteps([first, ...rows].map((r, step_index) =>
    JSON.stringify({ step_index, ...r })).join('\n'))
  const sqliteData = {
    workspacePath: null, recordedBranch: null, stepTimings: new Map(), compactionSteps: [1],
    generations: [{
      index: 0, stepIndices: [0], modelName: 'agy', responseModel: 'agy', modelEnum: null,
      providerInputTokens: 90000, inputTokens: 10000, cacheReadTokens: 80000,
      outputTokens: 500, thinkingTokens: 0, ttftMs: null, streamingMs: 5000,
      context: { usedTokens: 90000, maxTokens: 512000, categories: [
        { key: 'sys', label: 'System Prompt', tokens: 4000, children: [] },
        { key: 'chat', label: 'Chat Messages', tokens: 86000, children: [] }
      ] }
    }]
  }
  test('updates context without inventing a request, then reconciles only once', () => {
    const opts = { ...options, sqliteData }
    const before = mergeAgySteps(steps(), opts)!
    const after = mergeAgySteps(steps(checkpoint), opts)!
    assert.equal(after.postCompact, 'estimated')
    assert.equal(after.contextUsed, 6000)
    assert.equal(after.compactionCount, 1)
    assert.equal(after.contextCategories.reduce((n, c) => n + c.tokens, 0), 6000)
    assert.deepEqual(after.turns, before.turns)
    assert.deepEqual(after.totals, before.totals)
    const next = mergeAgySteps(steps(checkpoint, { ...first, input_tokens: 7000, cache_read_tokens: 0 }), opts)!
    assert.equal(next.contextUsed, 7000)
    assert.equal(next.postCompact, undefined)
    assert.equal(next.compactionCount, 1)
    assert.equal(next.turns[1].flags.compacted, true)
    assert.equal(next.contextSource, 'transcript-estimate')
  })
  test('handles delayed SQLite and rejects unfinished or failed checkpoints', () => {
    const pending = mergeAgySteps(steps(checkpoint), options)!
    assert.equal(pending.postCompact, 'pending')
    assert.equal(pending.contextPercent, null)
    assert.equal(pending.compactionCount, 1)
    for (const status of ['RUNNING', 'ERROR', 'CANCELED']) {
      const rec = mergeAgySteps(steps({ ...checkpoint, status }), { ...options, sqliteData })!
      assert.equal(rec.compactionCount, 0)
      assert.equal(rec.contextUsed, 90000)
    }
  })
})
