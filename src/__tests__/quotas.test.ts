import { assert, describe, test } from 'orca/testing'
import { computeWeeklyPace, parseAccountListQuotas, QuotaFetcher, resolveOrcaBinary } from '../quotas'

describe('Quotas & 7-day pacing', () => {
  test('computeWeeklyPace classifies ahead, on-track, and under correctly', () => {
    const nowMs = 1_700_000_000_000
    const weekMs = 7 * 24 * 3600 * 1000
    // Halfway through the week -> 50% elapsed
    const halfResetsAt = nowMs + weekMs / 2

    const ahead = computeWeeklyPace(70, halfResetsAt, nowMs)
    assert.ok(ahead)
    assert.equal(ahead.elapsedPercent, 50)
    assert.equal(ahead.deltaPercent, 20)
    assert.equal(ahead.status, 'ahead')

    const onTrack = computeWeeklyPace(54, halfResetsAt, nowMs)
    assert.equal(onTrack?.status, 'on-track')

    const under = computeWeeklyPace(25, halfResetsAt, nowMs)
    assert.equal(under?.status, 'under')
  })

  test('parseAccountListQuotas parses AGY buckets and falls back to Codex rollout limits when CLI omits Codex', async () => {
    const nowMs = 1_797_085_600_000
    const mockCliPayload = {
      ok: true,
      result: {
        antigravity: {
          accounts: [{ id: 'a1' }, { id: 'a2' }],
          currentAccount: { email: 'user@example.com' }
        },
        codex: {
          systemDefault: { email: 'codex@example.com' }
        },
        rateLimits: {
          antigravity: {
            status: 'ok',
            updatedAt: nowMs - 1000,
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Gemini Models · Five Hour',
                group: 'Gemini Models',
                windowMinutes: 300,
                usedPercent: 21,
                resetsAt: nowMs + 7200_000
              },
              {
                id: 'gemini-weekly',
                name: 'Gemini Models · Weekly',
                group: 'Gemini Models',
                windowMinutes: 10080,
                usedPercent: 18,
                resetsAt: nowMs + 3.5 * 24 * 3600_000
              }
            ]
          },
          codex: {
            status: 'unavailable',
            error: 'No CLI quota'
          }
        }
      }
    }

    const fetcher = new QuotaFetcher({
      runner: async () => mockCliPayload,
      ttlMs: 60_000
    })

    const quotas = await fetcher.getQuotas(
      {
        updatedAt: nowMs - 500,
        planType: 'plus',
        session: { usedPercent: 15, windowMinutes: 300, resetsAt: nowMs + 3600_000 },
        weekly: { usedPercent: 8, windowMinutes: 10080, resetsAt: nowMs + 5 * 24 * 3600_000 }
      },
      { nowMs }
    )

    assert.equal(quotas.antigravity.status, 'ok')
    assert.equal(quotas.antigravity.accountCount, 2)
    assert.equal(quotas.antigravity.accountLabel, 'user@example.com')
    assert.equal(quotas.antigravity.buckets.length, 2)
    assert.equal(quotas.antigravity.buckets[1].pace?.elapsedPercent, 50)

    assert.equal(quotas.codex.status, 'ok')
    assert.equal(quotas.codex.planType, 'plus')
    assert.equal(quotas.codex.buckets.length, 2)
    assert.equal(quotas.codex.buckets[0].usedPercent, 15)

    const empty = parseAccountListQuotas(null, null, nowMs)
    assert.equal(empty.antigravity.status, 'unavailable')
    assert.equal(empty.codex.status, 'unavailable')
  })
})

describe('Quota refresh and account selection', () => {
  test('uses the active account and keeps monthly limits out of weekly pacing', () => {
    const { codex } = parseAccountListQuotas({ ok: true, result: {
      codex: { activeAccountId: 'b', systemDefault: { email: 'a' }, accounts: [{ id: 'b', email: 'b' }] },
      rateLimits: { codex: { monthly: { usedPercent: 20, windowMinutes: 43200 } } }
    } }, null)
    assert.equal(codex.accountLabel, 'b')
    assert.equal(codex.buckets[0].windowLabel, 'monthly')
    assert.equal(codex.buckets[0].pace, null)
  })

  test('returns immediately, coalesces reads and backs off after a failed refresh', async () => {
    let calls = 0
    let finish!: (value: unknown) => void
    const pending = new Promise<unknown>(resolve => { finish = resolve })
    const fetcher = new QuotaFetcher({ runner: async () => {
      if (++calls > 1) throw new Error('offline')
      return pending
    } })
    let notify!: () => void
    const refreshed = new Promise<void>(resolve => { notify = resolve })
    const opts = { nowMs: 1000, onRefresh: notify }
    const first = await fetcher.getQuotas(null, opts)
    assert.equal(first.codex.buckets.length, 0)
    await fetcher.getQuotas(null, opts)
    assert.equal(calls, 1)
    finish({ ok: true, result: { rateLimits: { codex: { session: { usedPercent: 12 } } } } })
    await refreshed
    await fetcher.getQuotas(null, { nowMs: 2000, force: true })
    const cached = await fetcher.getQuotas(null, { nowMs: 5000 })
    assert.equal(calls, 2)
    assert.equal(cached.codex.buckets[0].usedPercent, 12)
    await fetcher.getQuotas(null, { nowMs: 32000 })
    assert.equal(calls, 3)
  })

  test('resolveOrcaBinary finds resources/bin/orca.exe from both Orca.exe and bun-aot/orca-runtime.exe', () => {
    const existing = new Set([
      'C:\\Users\\test\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
    ])
    const exists = (p: string) => existing.has(p)
    if (process.platform === 'win32') {
      assert.equal(
        resolveOrcaBinary({}, 'C:\\Users\\test\\AppData\\Local\\Programs\\orca\\resources\\runtime\\bun-aot\\orca-runtime.exe', exists),
        'C:\\Users\\test\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
      )
      assert.equal(
        resolveOrcaBinary({}, 'C:\\Users\\test\\AppData\\Local\\Programs\\orca\\Orca.exe', exists),
        'C:\\Users\\test\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
      )
      assert.equal(
        resolveOrcaBinary({}, 'C:\\missing\\orca-runtime.exe', () => false),
        'orca'
      )
    }
  })
})
