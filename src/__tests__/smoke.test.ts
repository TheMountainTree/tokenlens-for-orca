import { assert, describe, test } from 'orca/testing'
import { buildPowertoolsSnapshot, buildStatusBarItems } from '../aggregator'
import { formatCost, formatTokensShort, getStrings } from '../panel/i18n'
import { QuotaFetcher } from '../quotas'
import { LocalTranscriptScanner } from '../scanner'

describe('Panel helpers and real local read-only scan smoke check', () => {
  test('i18n formatters work for zh-CN and en', () => {
    const zh = getStrings('zh-CN')
    const en = getStrings('en')
    assert.equal(zh.tabs.context, '上下文 / KV')
    assert.equal(en.tabs.context, 'Context & KV')
    assert.equal(formatTokensShort(52_400), '52.4K')
    assert.equal(formatCost(1.25, 'CNY', 7.2), '¥9.00')
  })

  test('LocalTranscriptScanner discovers local AGY/Codex sessions read-only and builds valid snapshot & status bar items', async () => {
    const scanner = new LocalTranscriptScanner()
    const batches = scanner.scanBatches()
    const first = batches.next()
    assert.equal(first.value.loadingHistory, !first.done)
    assert.ok(first.value.records.length <= 2)
    const initialCount = first.value.records.length
    let step = first
    while (!step.done) step = batches.next()
    const res = step.value
    assert.equal(res.loadingHistory, false)
    assert.equal(first.value.records.length, initialCount)
    assert.ok(Array.isArray(res.records))
    const agyCount = res.records.filter((r) => r.agent === 'antigravity').length
    const cdxCount = res.records.filter((r) => r.agent === 'codex').length

    const quotas = await new QuotaFetcher({ runner: async () => null }).getQuotas(
      res.latestCodexRateLimits
    )

    const snapshot = buildPowertoolsSnapshot({
      records: res.records,
      hostContext: {
        focusedWorkspace: {
          id: 'ws-local',
          name: 'orca_ws',
          path: 'F:\\AI_Data\\orca_ws',
          branch: 'main'
        },
        workspaces: [
          {
            id: 'ws-local',
            name: 'orca_ws',
            path: 'F:\\AI_Data\\orca_ws',
            branch: 'main'
          }
        ],
        liveAgents: [],
        historySessions: []
      },
      quotas,
      settings: {
        currency: 'USD',
        usdToCnyRate: 7.2,
        contextWarnPercent: 70,
        contextDangerPercent: 85,
        kvDropThresholdPercent: 25,
        showStatusBarQuota: true
      },
      scope: 'all',
      agentFilter: 'all',
      selectedSessionKey: null
    })

    const barItems = buildStatusBarItems(snapshot)
    assert.equal(barItems.length, 2)
    assert.ok(barItems[0].text.length <= 64)
    assert.ok(barItems[0].tooltip.length <= 256)
    assert.ok(barItems[1].text.length <= 64)
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') < 180 * 1024)

    // Verify real local discovery on this workstation when sessions exist
    assert.ok(agyCount > 0, `Expected local AGY sessions > 0, got ${agyCount}`)
    assert.ok(cdxCount > 0, `Expected local Codex sessions > 0, got ${cdxCount}`)
    const sampleAgy = res.records.find((r) => r.agent === 'antigravity')!
    const sampleCdx = res.records.find((r) => r.agent === 'codex')!
    assert.ok(sampleAgy.contextUsed > 0)
    assert.ok(sampleCdx.contextUsed > 0)
    assert.ok(sampleCdx.contextWindow && sampleCdx.contextWindow > 0)
  })
})
