import { assert, describe, test } from 'orca/testing'
import {
  buildCacheStatusBarItem,
  getCacheRemainingMs,
  type CacheStatusBarSession,
  type StatusBarPayload
} from '../aggregator'
import { CACHE_TICK_BUFFER_MS, createCacheTicker, nextCacheTickDelayMs } from '../worker'

function createFakeScheduler(startMs: number) {
  let currentMs = startMs
  let nextId = 1
  const pending = new Map<number, { fn: () => void; at: number; delay: number }>()
  return {
    now: () => currentMs,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++
      pending.set(id, { fn, at: currentMs + ms, delay: ms })
      return id
    },
    clearTimer: (id: number) => {
      pending.delete(id)
    },
    pendingCount: () => pending.size,
    nextTimer: () => {
      let best: { id: number; fn: () => void; at: number; delay: number } | null = null
      for (const [id, entry] of pending) {
        if (!best || entry.at < best.at) best = { id, ...entry }
      }
      return best
    },
    async runNext(): Promise<{ delay: number; at: number } | null> {
      const next = this.nextTimer()
      if (!next) return null
      pending.delete(next.id)
      currentMs = next.at
      next.fn()
      await Promise.resolve()
      await Promise.resolve()
      return { delay: next.delay, at: next.at }
    }
  }
}

describe('KV cache status bar item & 1s aligned ticker', () => {
  test('buildCacheStatusBarItem aligns countdown text, tone, and tooltip elapsed seconds on exact whole-second boundaries', () => {
    const base = 1_700_000_000_000
    const agy: CacheStatusBarSession = { agent: 'antigravity', latestKvHitPercent: 85, updatedAt: base }
    const codex: CacheStatusBarSession = { agent: 'codex', latestKvHitPercent: 90, updatedAt: base }
    const dsh: CacheStatusBarSession = { agent: 'dsh', latestKvHitPercent: 70, updatedAt: base }
    const unobserved: CacheStatusBarSession = { agent: 'antigravity', latestKvHitPercent: null, updatedAt: base }

    assert.equal(buildCacheStatusBarItem(null, base).text, 'KV --')
    assert.equal(buildCacheStatusBarItem(unobserved, base).text, 'KV --')
    assert.equal(getCacheRemainingMs(unobserved, base), null)

    const cdxItem = buildCacheStatusBarItem(codex, base)
    assert.equal(cdxItem.text, 'KV ∞')
    assert.equal(cdxItem.tone, 'success')
    assert.equal(getCacheRemainingMs(codex, base), null)

    // Within [0, 999]ms, text, tone, and tooltip stay identical (no half-second duplicate IPC).
    const at0 = buildCacheStatusBarItem(agy, base)
    const at500 = buildCacheStatusBarItem(agy, base + 500)
    const at999 = buildCacheStatusBarItem(agy, base + 999)
    assert.equal(at0.text, 'KV 5:00')
    assert.equal(at0.tone, 'neutral')
    assert.match(at0.tooltip, /Last observation 0s ago\.$/)
    assert.deepEqual(at500, at0)
    assert.deepEqual(at999, at0)

    // At exactly 1000ms, both remaining time and tooltip elapsed seconds step together.
    const at1000 = buildCacheStatusBarItem(agy, base + 1000)
    assert.equal(at1000.text, 'KV 4:59')
    assert.match(at1000.tooltip, /Last observation 1s ago\.$/)

    // Warning tone begins cleanly at <20% (<60s -> 0:59), not mid-second.
    assert.equal(buildCacheStatusBarItem(agy, base + 240_999).text, 'KV 1:00')
    assert.equal(buildCacheStatusBarItem(agy, base + 240_999).tone, 'neutral')
    assert.equal(buildCacheStatusBarItem(agy, base + 241_000).text, 'KV 0:59')
    assert.equal(buildCacheStatusBarItem(agy, base + 241_000).tone, 'warning')

    // Last second holds 0:01 through 299_999ms, then expires cleanly at 300_000ms.
    assert.equal(buildCacheStatusBarItem(agy, base + 299_999).text, 'KV 0:01')
    assert.equal(buildCacheStatusBarItem(agy, base + 299_999).tone, 'warning')
    const expired = buildCacheStatusBarItem(agy, base + 300_000)
    assert.equal(expired.text, 'KV expired?')
    assert.equal(expired.tone, 'danger')
    assert.match(expired.tooltip, /Last observation 300s ago\.$/)

    // DSH uses 24h TTL.
    const dshItem = buildCacheStatusBarItem(dsh, base + 1000)
    assert.equal(dshItem.text, 'KV 1439:59')
    assert.equal(dshItem.tone, 'neutral')
  })

  test('createCacheTicker aligns to whole-second boundaries, decrements 1s at a time, and stops on expiry', async () => {
    const base = 1_700_000_000_000
    const agy: CacheStatusBarSession = { agent: 'antigravity', latestKvHitPercent: 80, updatedAt: base }
    const sched = createFakeScheduler(base + 297_350) // leftMs = 2650 -> KV 0:03
    const pushed: StatusBarPayload[] = []

    const ticker = createCacheTicker({
      now: sched.now,
      setTimer: sched.setTimer,
      clearTimer: sched.clearTimer,
      onTick: (item) => {
        pushed.push(item)
      }
    })

    ticker.sync(agy)
    assert.equal(ticker.isScheduled(), true)
    assert.equal(sched.pendingCount(), 1)
    assert.equal(sched.nextTimer()?.delay, 650 + CACHE_TICK_BUFFER_MS)

    await sched.runNext() // base + 298_020 -> leftMs = 1980 -> KV 0:02
    assert.equal(pushed.at(-1)?.text, 'KV 0:02')
    assert.match(pushed.at(-1)!.tooltip, /Last observation 298s ago\.$/)
    assert.equal(sched.nextTimer()?.delay, 980 + CACHE_TICK_BUFFER_MS)

    await sched.runNext() // base + 299_020 -> leftMs = 980 -> KV 0:01
    assert.equal(pushed.at(-1)?.text, 'KV 0:01')
    assert.match(pushed.at(-1)!.tooltip, /Last observation 299s ago\.$/)
    assert.equal(sched.nextTimer()?.delay, 980 + CACHE_TICK_BUFFER_MS)

    await sched.runNext() // base + 300_020 -> leftMs = 0 -> KV expired?
    assert.equal(pushed.at(-1)?.text, 'KV expired?')
    assert.equal(pushed.at(-1)?.tone, 'danger')
    assert.equal(ticker.isScheduled(), false)
    assert.equal(sched.pendingCount(), 0)

    // Exact whole-second boundary (leftMs % 1000 === 0) waits 1000 + buffer and never skips a second.
    assert.equal(nextCacheTickDelayMs(300_000), 1000 + CACHE_TICK_BUFFER_MS)
    const exactSched = createFakeScheduler(base)
    const exactPushed: StatusBarPayload[] = []
    const exactTicker = createCacheTicker({
      now: exactSched.now,
      setTimer: exactSched.setTimer,
      clearTimer: exactSched.clearTimer,
      onTick: (item) => {
        exactPushed.push(item)
      }
    })
    exactTicker.sync(agy)
    await exactSched.runNext()
    assert.equal(exactPushed[0]?.text, 'KV 4:59')
    exactTicker.dispose()
  })

  test('createCacheTicker stops on Codex, unobserved cache, null session, re-sync without duplicates, backoff, and dispose', async () => {
    const base = 1_700_000_000_000
    const agy: CacheStatusBarSession = { agent: 'antigravity', latestKvHitPercent: 75, updatedAt: base }
    const dsh: CacheStatusBarSession = { agent: 'dsh', latestKvHitPercent: 60, updatedAt: base }
    const codex: CacheStatusBarSession = { agent: 'codex', latestKvHitPercent: 95, updatedAt: base }
    const unobserved: CacheStatusBarSession = { agent: 'antigravity', latestKvHitPercent: null, updatedAt: base }

    const sched = createFakeScheduler(base + 10_250)
    let nextBackoff: number | null = null
    const pushed: StatusBarPayload[] = []

    const ticker = createCacheTicker({
      now: sched.now,
      setTimer: sched.setTimer,
      clearTimer: sched.clearTimer,
      onTick: (item) => {
        pushed.push(item)
        return nextBackoff
      }
    })

    // Repeated syncs replace the existing timer without leaking duplicates.
    ticker.sync(agy)
    ticker.sync(agy)
    assert.equal(ticker.isScheduled(), true)
    assert.equal(sched.pendingCount(), 1)

    // Switching to Codex stops the timer cleanly.
    ticker.sync(codex)
    assert.equal(ticker.isScheduled(), false)
    assert.equal(sched.pendingCount(), 0)

    // Switching to DSH restarts the timer; unobserved or null stops it.
    ticker.sync(dsh)
    assert.equal(ticker.isScheduled(), true)
    ticker.sync(unobserved)
    assert.equal(ticker.isScheduled(), false)
    ticker.sync(agy)
    assert.equal(ticker.isScheduled(), true)
    ticker.sync(null)
    assert.equal(ticker.isScheduled(), false)

    // Rate-limit backoff returned from onTick delays the next tick.
    ticker.sync(agy)
    nextBackoff = 2500
    await sched.runNext()
    assert.equal(pushed.length, 1)
    assert.ok((sched.nextTimer()?.delay ?? 0) >= 2500)

    // dispose() clears active timer and prevents any future scheduling.
    ticker.dispose()
    assert.equal(ticker.isScheduled(), false)
    assert.equal(sched.pendingCount(), 0)
    ticker.sync(agy)
    assert.equal(ticker.isScheduled(), false)
    assert.equal(sched.pendingCount(), 0)
  })
})
