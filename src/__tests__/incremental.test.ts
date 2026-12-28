import { assert, describe, test } from 'orca/testing'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCodexFile, TransientRolloutReadError, type CodexCursor } from '../codex-reader'
import { LocalTranscriptScanner } from '../scanner'
import { parseCodexRollout } from '../parsers'

function line(type: string, payload: object) {
  return JSON.stringify({ type, timestamp: '2026-12-13T00:00:00Z', payload }) + '\r\n'
}

function count(total: number) {
  return line('event_msg', {
    type: 'token_count', rate_limits: { primary: { used_percent: 10 } },
    info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: total, output_tokens: 10 } }
  })
}

function fixture(run: (write: (data: Buffer, reset?: boolean) => ReturnType<typeof readCodexFile>) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-codex-test-'))
  const path = join(dir, 'rollout.jsonl')
  let cursor: CodexCursor | undefined
  try {
    run((data, reset) => {
      const fd = openSync(path, reset ? 'w' : 'a')
      try {
        assert.equal(writeSync(fd, data, 0, data.length), data.length)
      } finally {
        closeSync(fd)
      }
      const options = { sourceFilePath: path, fallbackSessionId: 'session', mtimeMs: statSync(path).mtimeMs }
      const result = readCodexFile(options, cursor)
      const expected = parseCodexRollout(readFileSync(path, 'utf8'), options)
      assert.deepEqual(result.record, expected.record)
      assert.deepEqual(result.rateLimits, expected.rateLimits)
      cursor = result.cursor
      return result
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('Incremental Codex JSONL', () => {
  test('resumes at byte offsets, retries split UTF-8 and excludes duplicate counts', () => {
    fixture(write => {
      const first = write(Buffer.from(count(100)))
      const message = line('response_item', { type: 'message', role: 'user', content: '中文消息' })
      const split = Buffer.from(message.split('中')[0]).length + 1
      const partial = write(Buffer.from(message).subarray(0, split))
      assert.equal(partial.cursor.offset, first.cursor.offset)
      const next = write(Buffer.from(message).subarray(split))
      assert.equal(next.start, first.cursor.offset)
      const completed = write(Buffer.from(count(100) + line('event_msg', {
        type: 'task_complete', duration_ms: 3000, time_to_first_token_ms: 500
      })))
      assert.equal(first.record?.turns[0].ttftMs, null)
      assert.equal(completed.record?.turns[0].ttftMs, 500)
      write(Buffer.from(line('event_msg', { type: 'context_compacted' })))
      const final = write(Buffer.from(count(200).trimEnd()))
      assert.equal(final.record?.turns.length, 2)
      assert.equal(final.record?.compactionCount, 1)
      assert.equal(write(Buffer.from('\n')).start, final.cursor.offset)
    })
  })

  test('rebuilds after truncation or a longer rewrite with a changed boundary', () => {
    fixture(write => {
      write(Buffer.from(count(100) + count(200)))
      assert.equal(write(Buffer.from(count(300)), true).start, 0)
      const rewritten = write(Buffer.from(count(400) + count(500)), true)
      assert.equal(rewritten.start, 0)
      assert.equal(rewritten.record?.turns[0].contextUsed, 400)
    })
  })

  test('TransientRolloutReadError carries transient flag and scanAsync matches scan', async () => {
    const err = new TransientRolloutReadError('busy')
    assert.equal(err.transient, true)
    const dir = mkdtempSync(join(tmpdir(), 'orca-scan-async-'))
    try {
      const scanner = new LocalTranscriptScanner({ homeDir: dir, env: { ORCA_USER_DATA_PATH: dir, DSH_HOME: dir } })
      const syncRes = scanner.scan()
      const asyncRes = await scanner.scanAsync()
      assert.deepEqual(asyncRes.records, syncRes.records)
      assert.equal(asyncRes.loadingHistory, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
