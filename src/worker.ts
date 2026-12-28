import { watchChatTitle } from './uia'
import { readDsh } from './dsh'
import { readFileSync } from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildCacheStatusBarItem,
  buildPowertoolsSnapshot,
  buildStatusBarItems,
  getCacheRemainingMs,
  type CacheStatusBarSession,
  type OrcaHostContextData,
  type StatusBarPayload,
  sanitizeJsonValue
} from './aggregator'
import { exportSessionMarkdown, type ParsedSessionRecord } from './parsers'
import type {
  AgentFilter,
  AgentRunState,
  DisplayCurrency,
  ExportMarkdownResult,
  PowertoolsSettingsView,
  PowertoolsSnapshot,
  ScopeFilter,
  SnapshotQueryInput
} from './protocol'
import { QuotaFetcher } from './quotas'
import { LocalTranscriptScanner, resolveOrcaDataDirs } from './scanner'
import { createChatReader } from './active-chat'

const IDLE_POLL_SECONDS = 15
const HOST_RPC_TIMEOUT_MS = 4000
const STATUS_BAR_TIMEOUT_MS = 2000
const FORCE_QUOTA_WAIT_MS = 1500
export const CACHE_TICK_BUFFER_MS = 20

export function nextCacheTickDelayMs(leftMs: number): number {
  return ((leftMs % 1000) || 1000) + CACHE_TICK_BUFFER_MS
}

export interface CacheTickerDeps<TTimer = ReturnType<typeof setTimeout>> {
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => TTimer
  clearTimer?: (handle: TTimer) => void
  onTick: (item: StatusBarPayload) => Promise<number | null | void> | number | null | void
}

export function createCacheTicker<TTimer = ReturnType<typeof setTimeout>>(deps: CacheTickerDeps<TTimer>) {
  const now = deps.now ?? Date.now
  const setTimer =
    deps.setTimer ??
    (((fn: () => void, ms: number) => {
      const handle = setTimeout(fn, ms)
      if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
        ;(handle as { unref?: () => void }).unref?.()
      }
      return handle
    }) as unknown as (fn: () => void, ms: number) => TTimer)
  const clearTimer = deps.clearTimer ?? (clearTimeout as unknown as (handle: TTimer) => void)

  let timer: TTimer | null = null
  let currentActive: CacheStatusBarSession | null = null
  let disposed = false
  let inFlight = false
  let pendingTick = false
  let generation = 0

  function stop(): void {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  function schedule(active: CacheStatusBarSession | null, referenceNowMs = now(), minDelayMs = 0): void {
    stop()
    currentActive = active
    generation += 1
    if (disposed || !active) return
    const leftMs = getCacheRemainingMs(active, referenceNowMs)
    if (leftMs === null || leftMs <= 0) return
    const targetAt = referenceNowMs + nextCacheTickDelayMs(leftMs)
    const delay = Math.max(1, minDelayMs, targetAt - now())
    const gen = generation
    timer = setTimer(() => {
      timer = null
      if (disposed || gen !== generation || !currentActive) return
      void tick(gen)
    }, delay)
  }

  async function tick(gen: number): Promise<void> {
    if (disposed || gen !== generation || !currentActive) return
    if (inFlight) {
      pendingTick = true
      return
    }
    const active = currentActive
    inFlight = true
    let backoffMs = 0
    try {
      const res = await deps.onTick(buildCacheStatusBarItem(active, now()))
      if (typeof res === 'number' && Number.isFinite(res) && res > 0) {
        backoffMs = res
      }
    } finally {
      inFlight = false
    }
    if (disposed) return
    if (pendingTick) {
      pendingTick = false
      if (currentActive && timer === null) schedule(currentActive, now(), backoffMs)
      return
    }
    if (gen !== generation || currentActive !== active) return
    schedule(active, now(), backoffMs)
  }

  function dispose(): void {
    disposed = true
    generation += 1
    currentActive = null
    pendingTick = false
    stop()
  }

  return {
    sync: (active: CacheStatusBarSession | null, referenceNowMs?: number) => schedule(active, referenceNowMs),
    stop,
    dispose,
    isScheduled: () => timer !== null
  }
}

let activeDeactivate: (() => void) | null = null

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<T>(resolve => {
    timer = setTimeout(() => resolve(fallback), ms)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      ;(timer as { unref?: () => void }).unref?.()
    }
  })
  return Promise.race([
    promise.finally(() => {
      if (timer !== null) clearTimeout(timer)
    }),
    timeout
  ])
}

function delayMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      ;(timer as { unref?: () => void }).unref?.()
    }
  })
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function clampNum(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function normalizeAgentState(raw: string | undefined): AgentRunState {
  if (raw === 'working' || raw === 'waiting' || raw === 'blocked' || raw === 'done') return raw
  return 'done'
}

export function sessionPriorities(host: OrcaHostContextData): Map<string, number> {
  const priority = new Map<string, number>()
  const focused = host.focusedWorkspace?.id
  const running = new Set(host.liveAgents.filter(a => a.state !== 'done').map(a => a.sessionId))
  for (const id of running) if (id) priority.set(id, 2)
  for (const session of host.historySessions) {
    const local = focused && session.workspaceId === focused
    const active = session.running || running.has(session.sessionId)
    if (active || local) priority.set(session.sessionId, local ? (active ? 4 : 3) : 2)
  }
  return priority
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  activeDeactivate?.()

  const scanner = new LocalTranscriptScanner()
  const quotaFetcher = new QuotaFetcher()

  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let inFlightBuild: Promise<PowertoolsSnapshot> | null = null

  let currentScope: ScopeFilter = 'workspace'
  let currentAgentFilter: AgentFilter = 'all'
  let currentSelectedKey: string | null = null
  const chatReader = createChatReader(resolveOrcaDataDirs())
  let activeChat: string | null = null
  let preview: { key: string; until: number } | null = null
  let focusWorkspace: string | null = null
  let lastObservedDbWorkspace: string | null = null
  function updateFocus(host: OrcaHostContextData): boolean {
    const workspace = host.focusedWorkspace?.id ?? null
    if (workspace !== focusWorkspace) {
      preview = null
      activeChat = null
      currentSelectedKey = null
      focusWorkspace = workspace
      lastObservedDbWorkspace = null
    }
    const saved = chatReader.read(workspace)
    if (preview && Date.now() >= preview.until) preview = null
    const key = preview?.key ?? saved
    if (!key || key === activeChat) return false
    activeChat = key
    currentSelectedKey = null
    return true
  }
  let latestRecords: ParsedSessionRecord[] = []
  let latestSnapshot: PowertoolsSnapshot | null = null

  const clearPoll = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  async function readRuntimeSettings(): Promise<PowertoolsSettingsView & { pollIntervalSeconds: number }> {
    try {
      const raw = await orca.settings.get()
      const currency: DisplayCurrency = raw.currency === 'CNY' ? 'CNY' : 'USD'
      const warnPct = clampInt(raw.contextWarnPercent, 70, 30, 95)
      const dangerPct = Math.max(warnPct + 5, clampInt(raw.contextDangerPercent, 85, 40, 99))
      return {
        pollIntervalSeconds: clampInt(raw.pollIntervalSeconds, 3, 1, 30),
        contextWarnPercent: warnPct,
        contextDangerPercent: Math.min(99, dangerPct),
        kvDropThresholdPercent: clampInt(raw.kvDropThresholdPercent, 25, 5, 80),
        currency,
        usdToCnyRate: clampNum(raw.usdToCnyRate, 7.2, 1, 20),
        showStatusBarQuota: raw.showStatusBarQuota !== false
      }
    } catch {
      return {
        pollIntervalSeconds: 3,
        contextWarnPercent: 70,
        contextDangerPercent: 85,
        kvDropThresholdPercent: 25,
        currency: 'USD',
        usdToCnyRate: 7.2,
        showStatusBarQuota: true
      }
    }
  }

  async function readHostContext(): Promise<OrcaHostContextData> {
    const [ctxRes, wsRes, agentsRes, histRes] = await Promise.allSettled([
      orca.host.has('workspace.readContext')
        ? withTimeout(orca.host.call('workspace.readContext'), HOST_RPC_TIMEOUT_MS, null)
        : Promise.resolve(null),
      orca.host.has('workspace.list')
        ? withTimeout(orca.host.call('workspace.list'), HOST_RPC_TIMEOUT_MS, { workspaces: [] })
        : Promise.resolve({ workspaces: [] }),
      orca.host.has('agents.list')
        ? withTimeout(orca.host.call('agents.list'), HOST_RPC_TIMEOUT_MS, { agents: [] })
        : Promise.resolve({ agents: [] }),
      orca.host.has('agent.listSessions')
        ? withTimeout(orca.host.call('agent.listSessions', { limit: 100 }), HOST_RPC_TIMEOUT_MS, { sessions: [] })
        : Promise.resolve({ sessions: [] })
    ])

    const workspaces =
      wsRes.status === 'fulfilled' && Array.isArray(wsRes.value?.workspaces)
        ? wsRes.value.workspaces.map((w) => ({
            id: w.id,
            name: w.name,
            path: w.path,
            branch: w.branch
          }))
        : []

    const wsById = new Map(workspaces.map((w) => [w.id, w]))

    let focusedWorkspace: OrcaHostContextData['focusedWorkspace'] = null
    if (ctxRes.status === 'fulfilled' && ctxRes.value) {
      const ctx = ctxRes.value
      const matched = ctx.workspaceId ? wsById.get(ctx.workspaceId) : undefined
      focusedWorkspace = {
        id: ctx.workspaceId ?? null,
        name: matched?.name ?? ctx.displayName,
        path: matched?.path ?? null,
        branch: ctx.branch || matched?.branch || null
      }
    }

    const liveAgents =
      agentsRes.status === 'fulfilled' && Array.isArray(agentsRes.value?.agents)
        ? agentsRes.value.agents.map((a) => ({
            terminalId: a.terminalId ?? null,
            title: a.title ?? null,
            agent: a.agent ?? null,
            state: normalizeAgentState(a.state),
            sessionId: a.sessionId ?? null
          }))
        : []

    const historySessions =
      histRes.status === 'fulfilled' && Array.isArray(histRes.value?.sessions)
        ? histRes.value.sessions.map((s) => ({
            sessionId: s.sessionId,
            agent: s.agent,
            title: s.title,
            workspaceId: s.workspaceId ?? null,
            running: Boolean(s.running)
          }))
        : []

    return { focusedWorkspace, workspaces, liveAgents, historySessions }
  }

  const statusValues = new Map<string, string>()
  async function updateStatusBarItem(item: StatusBarPayload): Promise<number | null> {
    if (disposed || !orca.host.has('statusBar.update')) return null
    try {
      const value = JSON.stringify(item)
      if (statusValues.get(item.id) === value) return null
      await withTimeout(orca.host.call('statusBar.update', item), STATUS_BAR_TIMEOUT_MS, undefined)
      statusValues.set(item.id, value)
    } catch (err) {
      orca.log(`statusBar.update(${item.id}) skipped: ${err instanceof Error ? err.message : String(err)}`)
      const hostErr = err as { code?: unknown; retryAfterMs?: unknown } | null
      if (hostErr?.code === 'rate_limited' && typeof hostErr.retryAfterMs === 'number' && hostErr.retryAfterMs > 0) {
        return hostErr.retryAfterMs
      }
    }
    return null
  }

  const cacheTicker = createCacheTicker({
    onTick: (item) => updateStatusBarItem(item)
  })

  async function syncStatusBar(snapshot: PowertoolsSnapshot): Promise<void> {
    if (disposed || !orca.host.has('statusBar.update')) {
      cacheTicker.stop()
      return
    }
    const nowMs = Date.now()
    for (const item of buildStatusBarItems(snapshot, nowMs)) {
      await updateStatusBarItem(item)
    }
    const active = snapshot.activeSession?.summary ?? snapshot.sessions[0] ?? null
    cacheTicker.sync(active, nowMs)
  }

  function scheduleNextPoll(pollSeconds: number, hasWorkingAgent: boolean): void {
    clearPoll()
    if (disposed) return
    const waitMs = (hasWorkingAgent ? pollSeconds : Math.max(pollSeconds, IDLE_POLL_SECONDS)) * 1000
    const handle = setTimeout(() => {
      pollTimer = null
      if (!disposed) {
        void refreshAll({ forceQuotas: false })
      }
    }, waitMs)
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      ;(handle as { unref?: () => void }).unref?.()
    }
    pollTimer = handle
  }

  type RuntimeSettings = Awaited<ReturnType<typeof readRuntimeSettings>>
  let data: {
    runtimeSettings: RuntimeSettings
    scanRes: ReturnType<LocalTranscriptScanner['scan']>
    hostContext: OrcaHostContextData
  } | undefined
  let signature = ''

  function project(source: NonNullable<typeof data>, broadcast: boolean): PowertoolsSnapshot {
    const { runtimeSettings, scanRes, hostContext } = source
    const quotas = quotaFetcher.peek(scanRes.latestCodexRateLimits)
    const scanWarning =
      scanRes.errorCount > 0 ? `Skipped ${scanRes.errorCount} unreadable transcript file(s)` : null

    const snapshot = buildPowertoolsSnapshot({
      records: scanRes.records,
      hostContext,
      quotas,
      settings: {
        currency: runtimeSettings.currency,
        usdToCnyRate: runtimeSettings.usdToCnyRate,
        contextWarnPercent: runtimeSettings.contextWarnPercent,
        contextDangerPercent: runtimeSettings.contextDangerPercent,
        kvDropThresholdPercent: runtimeSettings.kvDropThresholdPercent,
        showStatusBarQuota: runtimeSettings.showStatusBarQuota
      },
      scope: currentScope,
      agentFilter: currentAgentFilter,
      selectedSessionKey: currentSelectedKey ?? activeChat,
      loadingHistory: scanRes.loadingHistory,
      scanWarning
    })

    // Countdown labels change once a minute even when the provider payload is unchanged.
    const minute = Math.floor(snapshot.updatedAt / 60_000)
    const next = JSON.stringify({ ...snapshot, updatedAt: minute })
    if (!disposed && next !== signature) {
      if (!scanRes.loadingHistory && currentSelectedKey !== snapshot.selectedSessionKey) currentSelectedKey = null
      signature = next
      latestSnapshot = snapshot
      if (broadcast) orca.panels.post('powertools.snapshot', snapshot)
    }
    return latestSnapshot ?? snapshot
  }

  let historyTimer: ReturnType<typeof setTimeout> | null = null
  let queued = false

  function schedulePolling(source: NonNullable<typeof data>) {
    scheduleNextPoll(source.runtimeSettings.pollIntervalSeconds, source.hostContext.liveAgents.some(a => a.state === 'working'))
  }

  function scheduleHistory(
    source: NonNullable<typeof data>,
    batches: ReturnType<LocalTranscriptScanner['scanBatches']>,
    nextPreview = Date.now() + 100
  ) {
    if (disposed) return
    historyTimer = setTimeout(() => {
      historyTimer = null
      if (disposed || data !== source) return
      const next = batches.next()
      source.scanRes = next.value
      latestRecords = next.value.records
      // Avoid repainting every batch. Publish early if the workspace was initially empty.
      if (next.done || (!latestSnapshot?.activeSession && Date.now() >= nextPreview)) {
        void syncStatusBar(project(source, true))
        nextPreview = Date.now() + 100
      }
      if (!next.done) scheduleHistory(source, batches, nextPreview)
      else if (queued) {
        queued = false
        queueRefresh()
      } else schedulePolling(source)
    }, 5)
  }

  function queueRefresh(): void {
    if (disposed) return
    if (inFlightBuild || historyTimer !== null) {
      queued = true
      return
    }
    clearPoll()
    pollTimer = setTimeout(() => {
      if (!disposed) void refreshAll()
    }, 120)
  }

  async function refreshAll(options?: {
    forceQuotas?: boolean
    broadcastPanel?: boolean
  }): Promise<PowertoolsSnapshot> {
    if (inFlightBuild) {
      if (!options?.forceQuotas) return inFlightBuild
      await inFlightBuild
      if (disposed && latestSnapshot) return latestSnapshot
      return refreshAll(options)
    }

    if (historyTimer !== null) {
      clearTimeout(historyTimer)
      historyTimer = null
    }
    clearPoll()
    const task = (async (): Promise<PowertoolsSnapshot> => {
      const [runtimeSettings, hostContext] = await Promise.all([readRuntimeSettings(), readHostContext()])
      if (disposed && latestSnapshot) return latestSnapshot
      const onQuotaRefresh = () => {
        if (!disposed && data) void syncStatusBar(project(data, true))
      }
      const quotaTask = quotaFetcher.getQuotas(null, {
        force: options?.forceQuotas,
        onRefresh: onQuotaRefresh
      })
      if (options?.forceQuotas) {
        void quotaTask.then(onQuotaRefresh, () => {})
      }
      const cold = !data && !options?.forceQuotas
      updateFocus(hostContext)
      const priority = sessionPriorities(hostContext)
      if (activeChat) priority.set(activeChat.split(':')[1], 5)
      const scanOpts = {
        kvDropThresholdPercent: runtimeSettings.kvDropThresholdPercent,
        priority,
        force: options?.forceQuotas
      }
      let scanRes: ReturnType<LocalTranscriptScanner['scan']>
      let batches: ReturnType<LocalTranscriptScanner['scanBatches']> | null = null
      if (cold) {
        batches = scanner.scanBatches(scanOpts, true)
        scanRes = batches.next().value
      } else {
        scanRes = await scanner.scanAsync(scanOpts, () => disposed)
      }
      if (options?.forceQuotas) {
        await Promise.race([quotaTask.catch(() => {}), delayMs(FORCE_QUOTA_WAIT_MS)])
      } else {
        await quotaTask
      }
      if (disposed && latestSnapshot) return latestSnapshot
      latestRecords = scanRes.records
      data = { runtimeSettings, hostContext, scanRes }
      const snapshot = project(data, options?.broadcastPanel !== false)
      await syncStatusBar(snapshot)
      if (batches && scanRes.loadingHistory) scheduleHistory(data, batches)
      else schedulePolling(data)
      return latestSnapshot ?? snapshot
    })()

    inFlightBuild = task
    try {
      return await task
    } finally {
      if (inFlightBuild === task) inFlightBuild = null
      if (queued) {
        queued = false
        queueRefresh()
      }
    }
  }

  function applyQuerySelection(input?: SnapshotQueryInput): void {
    if (!input || typeof input !== 'object') return
    if (input.scope === 'workspace' || input.scope === 'all') {
      currentScope = input.scope
    }
    if (input.agentFilter === 'all' || input.agentFilter === 'antigravity' || input.agentFilter === 'codex' || input.agentFilter === 'dsh') {
      currentAgentFilter = input.agentFilter
    }
    if (input.selectedSessionKey !== undefined) {
      currentSelectedKey = input.selectedSessionKey || null
    }
  }

  const disposables = [
    orca.commands.register('powertools.refresh', async () => {
      const snap = await refreshAll({ forceQuotas: true, broadcastPanel: true })
      const ctx = snap.activeSession?.summary
      return ctx
        ? `Refreshed (${ctx.agent}: ${ctx.contextUsed.toLocaleString()} ctx, KV ${ctx.latestKvHitPercent ?? '--'}%)`
        : 'Refreshed AGY & Codex telemetry'
    }),

    orca.panels.handle('powertools.getSnapshot', async (input) => {
      // A remounted page can reuse the previous view without rebuilding the overview.
      if (latestSnapshot && !input?.forceRefresh && input?.scope === undefined &&
          input?.agentFilter === undefined && input?.selectedSessionKey === undefined) {
        return latestSnapshot
      }
      applyQuerySelection(input)
      if (data && !input?.forceRefresh) {
        const snapshot = project(data, false)
        void syncStatusBar(snapshot)
        return snapshot
      }
      return refreshAll({
        forceQuotas: Boolean(input?.forceRefresh),
        broadcastPanel: false
      })
    }),

    orca.panels.handle('powertools.refresh', async (input) => {
      applyQuerySelection(input)
      return refreshAll({ forceQuotas: true, broadcastPanel: true })
    }),

    orca.panels.handle('powertools.focusTerminal', async (input) => {
      const terminalId = typeof input?.terminalId === 'string' ? input.terminalId.trim() : ''
      if (!terminalId || !orca.host.has('terminal.focus')) {
        return { focused: false }
      }
      return orca.host.call('terminal.focus', { terminalId })
    }),

    orca.panels.handle('powertools.exportMarkdown', async (input): Promise<ExportMarkdownResult> => {
      const key = typeof input?.sessionKey === 'string' ? input.sessionKey.trim() : ''
      const match = latestRecords.find((r) => r.sessionKey === key)
      if (!match) {
        return { ok: false, filename: 'session.md', markdown: '', error: 'Session not found' }
      }
      try {
        const rawContent = match.agent === 'dsh' ? readDsh(match.sourceFilePath) : readFileSync(match.sourceFilePath, 'utf8')
        const markdown = exportSessionMarkdown(match, rawContent)
        const safeSlug = match.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
        return sanitizeJsonValue({
          ok: true,
          filename: `${match.agent}-${safeSlug}.md`,
          markdown
        })
      } catch (err) {
        return {
          ok: false,
          filename: 'session.md',
          markdown: '',
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }),

    orca.events.on('workspace.changed', queueRefresh),
    orca.events.on('workspace.created', queueRefresh),
    orca.events.on('workspace.removed', queueRefresh),
    orca.events.on('agent.status.changed', queueRefresh),
    orca.settings.onDidChange(queueRefresh)
  ]

  // Tab changes within one workspace do not emit workspace.changed, and some
  // sidebar switches (e.g. Bot workspaces) may update profile-state ahead of host events.
  const focusTimer = setInterval(() => {
    if (disposed || !data) return
    const dbWs = chatReader.activeWorkspace()
    if (dbWs && dbWs !== focusWorkspace && dbWs !== lastObservedDbWorkspace) {
      lastObservedDbWorkspace = dbWs
      queueRefresh()
      return
    }
    if (!updateFocus(data.hostContext)) return
    void syncStatusBar(project(data, true))
  }, 250)

  // Keep the latest UI selection ahead of delayed writes, even on a quick A-B-A switch.
  const stopUIA = watchChatTitle(title => {
    if (disposed || !data || !focusWorkspace) return
    const key = title && chatReader.match(focusWorkspace, title)
    preview = key && latestRecords.some(r => r.sessionKey === key)
      ? { key, until: Date.now() + 2500 } : null
    if (preview && updateFocus(data.hostContext)) void syncStatusBar(project(data, true))
  })

  activeDeactivate = () => {
    cacheTicker.dispose()
    stopUIA()
    clearInterval(focusTimer)
    chatReader.close()
    disposed = true
    if (historyTimer !== null) clearTimeout(historyTimer)
    clearPoll()
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore dispose failure.
      }
    }
  }

  // Register handlers immediately. A cold panel request joins the same in-flight build.
  void refreshAll({ forceQuotas: false, broadcastPanel: false }).catch(() => {
    if (disposed) return
    orca.log('Initial snapshot failed; retrying on the next poll')
    scheduleNextPoll(3, true)
  })
}

export function deactivate(): void {
  activeDeactivate?.()
  activeDeactivate = null
}
