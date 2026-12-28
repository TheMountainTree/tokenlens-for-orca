import { formatShortModelName } from './models'
import { type ParsedSessionRecord, toSessionSummary } from './parsers'
import type {
  AgentFilter,
  AgentKind,
  AgentRunState,
  AgentStatsRow,
  DailyActivityBucket,
  ModelStatsRow,
  OverviewPeriod,
  OverviewSnapshot,
  PeriodStats,
  PowertoolsSettingsView,
  PowertoolsSnapshot,
  QuotasSnapshot,
  ScopeFilter,
  SessionDetail,
  SessionSummary,
  TurnTelemetry,
  WorkspaceMetaView
} from './protocol'

export interface OrcaHostContextData {
  focusedWorkspace: WorkspaceMetaView | null
  workspaces: Array<{
    id: string
    name: string
    path: string
    branch: string | null
  }>
  liveAgents: Array<{
    terminalId: string | null
    title: string | null
    agent: string | null
    state: AgentRunState
    sessionId: string | null
  }>
  historySessions: Array<{
    sessionId: string
    agent: string
    title: string
    workspaceId: string | null
    running: boolean
  }>
}

const MAX_SESSIONS_IN_SNAPSHOT = 80
const DEFAULT_MAX_TURNS_IN_DETAIL = 140
const MAX_SNAPSHOT_IPC_BYTES = 175 * 1024

export function normalizeFsPath(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const clean = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!clean) return null
  return process.platform === 'win32' || /^[A-Za-z]:/.test(clean) ? clean.toLowerCase() : clean
}

function pathMatchesWorkspace(sessionCwd: string | null, wsPath: string | null): boolean {
  const nc = normalizeFsPath(sessionCwd)
  const nw = normalizeFsPath(wsPath)
  if (!nc || !nw) return false
  return nc === nw || nc.startsWith(`${nw}/`)
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens < 1000) return String(Math.round(tokens))
  if (tokens < 1_000_000) {
    const k = tokens / 1000
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}K`
  }
  const m = tokens / 1_000_000
  return `${m >= 100 ? Math.round(m) : m.toFixed(2).replace(/\.?0+$/, '')}M`
}

function clampStr(raw: string, maxLen: number): string {
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 1)}…`
}

function sanitizeJsonNode(value: unknown): unknown {
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value
  if (t === 'number') {
    const n = value as number
    if (!Number.isFinite(n)) return 0
    return Object.is(n, -0) ? 0 : n
  }
  if (t === 'bigint') {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const it = typeof item
      if (item === undefined || it === 'function' || it === 'symbol') return null
      return sanitizeJsonNode(item)
    })
  }
  if (t === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const vt = typeof v
      if (v === undefined || vt === 'function' || vt === 'symbol') continue
      out[k] = sanitizeJsonNode(v)
    }
    return out
  }
  return null
}

export function sanitizeJsonValue<T>(value: T): T {
  return sanitizeJsonNode(value) as T
}

function localDateKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function localDayStartMs(nowMs: number): number {
  const d = new Date(nowMs)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function computePeriodStats(
  period: OverviewPeriod,
  startMs: number,
  records: readonly ParsedSessionRecord[]
): PeriodStats {
  let requests = 0
  let uncachedInput = 0
  let cacheRead = 0
  let cacheWrite = 0
  let output = 0
  let reasoning = 0
  let totalTokens = 0
  let costUsd = 0
  let cacheSavingsUsd = 0
  let kvNum = 0
  let kvDen = 0
  const sessionSet = new Set<string>()

  const agentAcc = new Map<
    AgentKind,
    {
      requests: number
      sessions: Set<string>
      uncachedInput: number
      cacheRead: number
      output: number
      totalTokens: number
      kvNum: number
      kvDen: number
      costUsd: number
      cacheSavingsUsd: number
    }
  >()

  const modelAcc = new Map<
    string,
    {
      model: string
      shortModel: string
      agent: AgentKind
      requests: number
      totalTokens: number
      kvNum: number
      kvDen: number
      costUsd: number
    }
  >()

  for (const rec of records) {
    for (const t of rec.turns) {
      if (t.timestampMs < startMs) continue
      requests += 1
      sessionSet.add(rec.sessionKey)
      uncachedInput += t.uncachedInput
      cacheRead += t.cacheRead
      cacheWrite += t.cacheWrite
      output += t.output
      reasoning += t.reasoning
      totalTokens += t.totalTokens
      if (t.costUsd !== null) costUsd += t.costUsd
      if (t.cacheSavingsUsd !== null) cacheSavingsUsd += t.cacheSavingsUsd
      if (t.contextUsed > 0) {
        kvNum += t.cacheRead
        kvDen += t.contextUsed
      }

      let aEntry = agentAcc.get(rec.agent)
      if (!aEntry) {
        aEntry = {
          requests: 0,
          sessions: new Set(),
          uncachedInput: 0,
          cacheRead: 0,
          output: 0,
          totalTokens: 0,
          kvNum: 0,
          kvDen: 0,
          costUsd: 0,
          cacheSavingsUsd: 0
        }
        agentAcc.set(rec.agent, aEntry)
      }
      aEntry.requests += 1
      aEntry.sessions.add(rec.sessionKey)
      aEntry.uncachedInput += t.uncachedInput
      aEntry.cacheRead += t.cacheRead
      aEntry.output += t.output + t.reasoning
      aEntry.totalTokens += t.totalTokens
      if (t.costUsd !== null) aEntry.costUsd += t.costUsd
      if (t.cacheSavingsUsd !== null) aEntry.cacheSavingsUsd += t.cacheSavingsUsd
      if (t.contextUsed > 0) {
        aEntry.kvNum += t.cacheRead
        aEntry.kvDen += t.contextUsed
      }

      const mKey = `${rec.agent}:${t.model}`
      let mEntry = modelAcc.get(mKey)
      if (!mEntry) {
        mEntry = {
          model: t.model,
          shortModel: t.shortModel || formatShortModelName(t.model),
          agent: rec.agent,
          requests: 0,
          totalTokens: 0,
          kvNum: 0,
          kvDen: 0,
          costUsd: 0
        }
        modelAcc.set(mKey, mEntry)
      }
      mEntry.requests += 1
      mEntry.totalTokens += t.totalTokens
      if (t.costUsd !== null) mEntry.costUsd += t.costUsd
      if (t.contextUsed > 0) {
        mEntry.kvNum += t.cacheRead
        mEntry.kvDen += t.contextUsed
      }
    }
  }

  const byAgent: AgentStatsRow[] = (['antigravity', 'codex', 'dsh'] as const)
    .map((agent) => {
      const e = agentAcc.get(agent)
      if (!e) {
        return {
          agent,
          requests: 0,
          sessions: 0,
          uncachedInput: 0,
          cacheRead: 0,
          output: 0,
          totalTokens: 0,
          kvHitPercent: null,
          costUsd: 0,
          cacheSavingsUsd: 0
        }
      }
      return {
        agent,
        requests: e.requests,
        sessions: e.sessions.size,
        uncachedInput: e.uncachedInput,
        cacheRead: e.cacheRead,
        output: e.output,
        totalTokens: e.totalTokens,
        kvHitPercent: e.kvDen > 0 ? round1((e.kvNum / e.kvDen) * 100) : null,
        costUsd: round4(e.costUsd),
        cacheSavingsUsd: round4(e.cacheSavingsUsd)
      }
    })

  const topModels: ModelStatsRow[] = [...modelAcc.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 8)
    .map((m) => ({
      model: m.model,
      shortModel: m.shortModel,
      agent: m.agent,
      requests: m.requests,
      totalTokens: m.totalTokens,
      kvHitPercent: m.kvDen > 0 ? round1((m.kvNum / m.kvDen) * 100) : null,
      costUsd: round4(m.costUsd)
    }))

  return {
    period,
    requests,
    sessions: sessionSet.size,
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    totalTokens,
    avgKvHitPercent: kvDen > 0 ? round1((kvNum / kvDen) * 100) : null,
    costUsd: round4(costUsd),
    cacheSavingsUsd: round4(cacheSavingsUsd),
    byAgent,
    topModels
  }
}

function buildDaily42d(nowMs: number, records: readonly ParsedSessionRecord[]): DailyActivityBucket[] {
  const todayStart = localDayStartMs(nowMs)
  const buckets = new Map<string, DailyActivityBucket>()
  const order: string[] = []

  for (let offset = 41; offset >= 0; offset--) {
    const d = new Date(todayStart)
    const dayMs = d.setDate(d.getDate() - offset)
    const key = localDateKey(dayMs)
    const label = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`
    order.push(key)
    buckets.set(key, {
      dateKey: key,
      label,
      agyTokens: 0,
      codexTokens: 0, dshTokens: 0,
      agyCostUsd: 0,
      codexCostUsd: 0,
      requests: 0
    })
  }

  for (const rec of records) {
    for (const t of rec.turns) {
      const key = localDateKey(t.timestampMs)
      const bucket = buckets.get(key)
      if (!bucket) continue
      bucket.requests += 1
      if (rec.agent === 'dsh') {
        bucket.dshTokens += t.totalTokens
      } else if (rec.agent === 'antigravity') {
        bucket.agyTokens += t.totalTokens
        if (t.costUsd !== null) bucket.agyCostUsd += t.costUsd
      } else {
        bucket.codexTokens += t.totalTokens
        if (t.costUsd !== null) bucket.codexCostUsd += t.costUsd
      }
    }
  }

  return order.map((k) => {
    const b = buckets.get(k)!
    return {
      ...b,
      agyCostUsd: round4(b.agyCostUsd),
      codexCostUsd: round4(b.codexCostUsd)
    }
  })
}

export function buildOverviewSnapshot(
  records: readonly ParsedSessionRecord[],
  nowMs = Date.now()
): OverviewSnapshot {
  const dayStart = localDayStartMs(nowMs)
  const weekStart = dayStart - 6 * 24 * 3600 * 1000
  const daily42d = buildDaily42d(nowMs, records)
  const monthStart = dayStart - 29 * 24 * 3600 * 1000
  return {
    periods: {
      day: computePeriodStats('day', dayStart, records),
      week: computePeriodStats('week', weekStart, records),
      month: computePeriodStats('month', monthStart, records)
    },
    daily42d,
    daily7d: daily42d.slice(-7)
  }
}

export function buildPowertoolsSnapshot(params: {
  records: readonly ParsedSessionRecord[]
  hostContext: OrcaHostContextData
  quotas: QuotasSnapshot
  settings: PowertoolsSettingsView
  scope: ScopeFilter
  agentFilter: AgentFilter
  selectedSessionKey: string | null
  loadingHistory?: boolean
  scanWarning?: string | null
  nowMs?: number
}): PowertoolsSnapshot {
  const nowMs = params.nowMs ?? Date.now()
  const { records, hostContext, quotas, settings, scope, agentFilter } = params

  const wsById = new Map<string, { id: string; name: string; path: string; branch: string | null }>()
  for (const ws of hostContext.workspaces) {
    wsById.set(ws.id, ws)
  }

  const liveBySessionId = new Map<
    string,
    { terminalId: string | null; title: string | null; state: AgentRunState }
  >()
  for (const live of hostContext.liveAgents) {
    if (live.sessionId) {
      liveBySessionId.set(live.sessionId, {
        terminalId: live.terminalId,
        title: live.title,
        state: live.state
      })
    }
  }

  const histBySessionId = new Map<
    string,
    { title: string; workspaceId: string | null; running: boolean }
  >()
  for (const hist of hostContext.historySessions) {
    histBySessionId.set(hist.sessionId, {
      title: hist.title,
      workspaceId: hist.workspaceId,
      running: hist.running
    })
  }

  // Enrich parsed sessions with Orca workspace, live terminal, and running status
  const enriched: Array<{ record: ParsedSessionRecord; summary: SessionSummary; inFocusedWorkspace: boolean }> = []
  const focusedPath = hostContext.focusedWorkspace?.path ?? null

  for (const rec of records) {
    const live = liveBySessionId.get(rec.sessionId)
    const hist = histBySessionId.get(rec.sessionId)
    const histWs = hist?.workspaceId ? wsById.get(hist.workspaceId) : undefined

    const matchedWs =
      histWs ??
      hostContext.workspaces.find((ws) => pathMatchesWorkspace(rec.cwd, ws.path))

    const running = Boolean(live && live.state !== 'done') || Boolean(hist?.running)
    const effectiveState: AgentRunState = live?.state ?? (hist?.running ? 'working' : rec.state)
    const inFocusedWorkspace = focusedPath
      ? pathMatchesWorkspace(rec.cwd, focusedPath) ||
        (matchedWs ? pathMatchesWorkspace(matchedWs.path, focusedPath) : false)
      : false

    const summary = toSessionSummary(rec, {
      workspaceName: matchedWs?.name ?? (rec.cwd ? rec.cwd.split(/[\\/]/).filter(Boolean).pop() || rec.cwd : 'Unknown'),
      branch: matchedWs?.branch ?? rec.branch,
      terminalId: live?.terminalId ?? null,
      running,
      state: effectiveState,
      title: rec.title || hist?.title || live?.title || rec.sessionId.slice(0, 8),
      sourceKind: rec.sourceKindHint === 'orca' || Boolean(hist) || Boolean(live) ? 'orca' : 'external'
    })

    enriched.push({ record: rec, summary, inFocusedWorkspace })
  }

  // Filter sessions for selector according to scope & engine filter
  let filtered = enriched.filter((item) => {
    if (agentFilter !== 'all' && item.record.agent !== agentFilter) return false
    if (scope === 'workspace' && focusedPath) {
      return item.inFocusedWorkspace
    }
    return true
  })

  // Sort: non-auxiliary & running first, then newest updatedAt
  filtered.sort((a, b) => {
    if (a.summary.isAuxiliary !== b.summary.isAuxiliary) {
      return a.summary.isAuxiliary ? 1 : -1
    }
    if (a.summary.running !== b.summary.running) {
      return a.summary.running ? -1 : 1
    }
    if (a.inFocusedWorkspace !== b.inFocusedWorkspace) {
      return a.inFocusedWorkspace ? -1 : 1
    }
    return b.summary.updatedAt - a.summary.updatedAt
  })

  // If workspace scope yielded empty but machine has sessions, keep user informed while fallback remains empty
  const cappedFiltered = filtered.slice(0, MAX_SESSIONS_IN_SNAPSHOT)
  const requested = filtered.find(x => x.summary.sessionKey === params.selectedSessionKey)
  if (requested && !cappedFiltered.includes(requested)) {
    cappedFiltered[cappedFiltered.length - 1] = requested
  }
  const sessions = cappedFiltered.map((x) => x.summary)

  // Resolve selected session
  const selectedItem = cappedFiltered.find(
    x => x.summary.sessionKey === params.selectedSessionKey
  ) ?? cappedFiltered.at(0)

  let activeSession: SessionDetail | null = null
  if (selectedItem) {
    const allTurns = selectedItem.record.turns
    const turns =
      allTurns.length > DEFAULT_MAX_TURNS_IN_DETAIL
        ? allTurns.slice(-DEFAULT_MAX_TURNS_IN_DETAIL)
        : allTurns
    const children = new Set(selectedItem.record.childKeys)
    const byKey = new Map(enriched.map(item => [item.record.sessionKey, item]))
    for (const { record } of enriched) {
      if (record.parentKey === selectedItem.record.sessionKey) children.add(record.sessionKey)
    }
    activeSession = {
      subagents: [...children].map(key => {
        const item = byKey.get(key)
        const name = item?.record.subagentName || key.split(':')[1].replace(/^session-/, '').slice(0, 8)
        if (!item) return { key, name, summary: null, turns: [] }
        const { postCompact, state, shortModel, contextUsed, contextWindow, contextPercent,
          latestKvHitPercent, latestTps, turnCount, latestTtftMs } = item.summary
        return {
          key, name,
          summary: { postCompact, state, shortModel, contextUsed, contextWindow, contextPercent,
            latestKvHitPercent, latestTps, turnCount, latestTtftMs },
          turns: item.record.turns.slice(-36).map(({ index, contextPercent, kvHitPercent, tps, flags }) =>
            ({ index, contextPercent, kvHitPercent, tps, flags }))
        }
      }),
      summary: selectedItem.summary,
      contextSource: selectedItem.record.contextSource,
      contextCategories: selectedItem.record.contextCategories,
      totals: selectedItem.record.totals,
      turnsTruncated: turns.length < allTurns.length,
      turns
    }
  }

  // Overview aggregates across matching engine filter (always across all local sessions so Stats stays rich)
  const overviewRecords =
    agentFilter === 'all' ? records : records.filter((r) => r.agent === agentFilter)
  const overview = buildOverviewSnapshot(overviewRecords, nowMs)

  let snapshot = sanitizeJsonValue<PowertoolsSnapshot>({
    focusedWorkspace: hostContext.focusedWorkspace,
    scope,
    agentFilter,
    selectedSessionKey: selectedItem ? selectedItem.summary.sessionKey : null,
    sessions,
    activeSession,
    quotas,
    overview,
    settings,
    updatedAt: nowMs,
    loadingHistory: params.loadingHistory ?? false,
    scanWarning: params.scanWarning ?? null
  })

  // Guard strictly under Orca's 256 KiB panel IPC limit
  if (snapshot.activeSession && Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_SNAPSHOT_IPC_BYTES) {
    // Keep each child's latest metrics even if its history exceeds the bridge budget.
    if (snapshot.activeSession.subagents.length) {
      snapshot.activeSession.subagents = snapshot.activeSession.subagents.map(s => ({ ...s, turns: [] }))
    }
    let cap = 60
    while (cap >= 15 && snapshot.activeSession && Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_SNAPSHOT_IPC_BYTES) {
      snapshot = {
        ...snapshot,
        activeSession: {
          ...snapshot.activeSession,
          turnsTruncated: true,
          turns: snapshot.activeSession.turns.slice(-cap)
        }
      }
      cap -= 20
    }
    if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_SNAPSHOT_IPC_BYTES) {
      snapshot = {
        ...snapshot,
        sessions: snapshot.sessions.slice(0, 25)
      }
    }
  }

  return snapshot
}

export interface StatusBarPayload {
  id: 'context' | 'quota' | 'cache'
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
  visible: boolean
}

export type CacheStatusBarSession = Pick<SessionSummary, 'agent' | 'latestKvHitPercent' | 'updatedAt'>

export function getCacheRemainingMs(
  active: CacheStatusBarSession | null,
  nowMs = Date.now()
): number | null {
  if (!active || active.latestKvHitPercent === null || active.agent === 'codex') return null
  const ttlMs = active.agent === 'antigravity' ? 5 * 60_000 : 24 * 60 * 60_000
  const idleMs = Math.max(0, nowMs - active.updatedAt)
  return Math.max(0, ttlMs - idleMs)
}

export function buildCacheStatusBarItem(
  active: CacheStatusBarSession | null,
  nowMs = Date.now()
): StatusBarPayload {
  // Logged-in Codex/Work sessions use long-lived cache. AGY and DSH timers are
  // deliberately marked as estimates because their exact server TTL is private.
  if (!active || active.latestKvHitPercent === null) {
    return {
      id: 'cache',
      text: 'KV --',
      tone: 'neutral',
      tooltip: 'No KV cache observation yet',
      visible: true
    }
  }
  if (active.agent === 'codex') {
    return {
      id: 'cache',
      text: 'KV ∞',
      tone: 'success',
      tooltip: 'Codex logged-in cache is long-lived. KV hit is still measured per request.',
      visible: true
    }
  }
  const ttlMs = active.agent === 'antigravity' ? 5 * 60_000 : 24 * 60 * 60_000
  const idleMs = Math.max(0, nowMs - active.updatedAt)
  const leftMs = Math.max(0, ttlMs - idleMs)
  const elapsedSec = Math.floor(idleMs / 1000)
  const leftSec = Math.ceil(leftMs / 1000)
  const min = Math.floor(leftSec / 60)
  const sec = leftSec % 60
  const text = leftSec > 0 ? `KV ${min}:${String(sec).padStart(2, '0')}` : 'KV expired?'
  const tone = leftSec === 0 ? 'danger' : leftSec < (ttlMs / 1000) * 0.2 ? 'warning' : 'neutral'
  return {
    id: 'cache',
    text,
    tone,
    tooltip: `${active.agent === 'antigravity' ? 'AGY' : 'DSH'} estimated cache idle timer. Exact TTL is not exposed. Last observation ${elapsedSec}s ago.`,
    visible: true
  }
}

export function buildStatusBarItems(snapshot: PowertoolsSnapshot, nowMs = Date.now()): StatusBarPayload[] {
  const active = snapshot.activeSession?.summary ?? snapshot.sessions[0] ?? null
  const { contextWarnPercent, contextDangerPercent, showStatusBarQuota } = snapshot.settings

  // 1. Context & KV Cache status bar item
  let ctxText = 'Ctx -- · KV --'
  let ctxTone: StatusBarPayload['tone'] = 'neutral'
  let ctxTooltip = 'Antigravity & Codex Context & KV Cache · Click to refresh'

  if (active) {
    const usedStr = active.postCompact === 'pending' ? '--' :
      (active.postCompact ? '≈' : '') + formatCompactTokens(active.contextUsed)
    const winStr = active.contextWindow ? `/${formatCompactTokens(active.contextWindow)}` : ''
    const pctStr = active.contextPercent !== null ? ` (${Math.round(active.contextPercent)}%)` : ''
    const kvStr = active.latestKvHitPercent !== null ? `${Math.round(active.latestKvHitPercent)}%` : '--'
    const engineTag = active.agent === 'dsh' ? 'DSH' : active.agent === 'antigravity' ? 'AGY' : 'CDX'
    ctxText = clampStr(`${engineTag} ${usedStr}${winStr}${pctStr} · KV ${kvStr}`, 64)

    const latestTurn: TurnTelemetry | undefined = snapshot.activeSession?.turns.at(-1)
    if (
      (active.contextPercent !== null && active.contextPercent >= contextDangerPercent) ||
      Boolean(latestTurn?.flags.cacheDrop)
    ) {
      ctxTone = 'danger'
    } else if (
      (active.contextPercent !== null && active.contextPercent >= contextWarnPercent) ||
      (active.latestKvHitPercent !== null && active.latestKvHitPercent < 50 && active.contextUsed >= 10_000)
    ) {
      ctxTone = 'warning'
    } else if (active.running && active.state === 'working') {
      ctxTone = 'accent'
    }

    ctxTooltip = clampStr(
      `${active.shortModel} · Ctx ${active.postCompact ? usedStr : active.contextUsed.toLocaleString()}${active.contextWindow ? `/${active.contextWindow.toLocaleString()}` : ''} · KV ${kvStr} (Avg ${active.avgKvHitPercent ?? '--'}%) · Compactions ${active.compactionCount} · Drops ${active.cacheDropCount}`,
      256
    )
  }

  // 2. Quotas & TPS status bar item
  const ag5h =
    snapshot.quotas.antigravity.buckets.find((b) => b.windowLabel === '5h') ??
    snapshot.quotas.antigravity.buckets[0]
  const cdx5h =
    snapshot.quotas.codex.buckets.find((b) => b.windowLabel === '5h') ??
    snapshot.quotas.codex.buckets[0]
  const agPart = ag5h ? `AGY ${Math.round(ag5h.usedPercent)}%` : 'AGY --'
  const cdxPart = cdx5h ? `CDX ${Math.round(cdx5h.usedPercent)}%` : 'CDX --'
  const liveTpsPart =
    active?.running && active.state === 'working' && active.latestTps !== null
      ? `${active.latestTps.toFixed(0)}t/s · `
      : ''

  const quotaText = clampStr(`${liveTpsPart}${agPart} · ${cdxPart}`, 64)
  const maxQuotaUsed = Math.max(ag5h?.usedPercent ?? 0, cdx5h?.usedPercent ?? 0)
  const quotaTone: StatusBarPayload['tone'] =
    maxQuotaUsed >= 90 ? 'danger' : maxQuotaUsed >= 75 ? 'warning' : 'neutral'
  const quotaTooltip = clampStr(
    `AGY ${ag5h?.windowLabel ?? '5h'}: ${ag5h ? `${ag5h.usedPercent}% used (${ag5h.remainingPercent}% left)` : 'N/A'} | Codex ${cdx5h?.windowLabel ?? '5h'}: ${cdx5h ? `${cdx5h.usedPercent}% used (${cdx5h.remainingPercent}% left)` : 'N/A'} · Click to refresh`,
    256
  )

  return [
    {
      id: 'context',
      text: ctxText,
      tone: ctxTone,
      tooltip: ctxTooltip,
      visible: true
    },
    {
      id: 'quota',
      text: quotaText,
      tone: quotaTone,
      tooltip: quotaTooltip,
      visible: showStatusBarQuota
    },
    buildCacheStatusBarItem(active, nowMs)
  ]
}
