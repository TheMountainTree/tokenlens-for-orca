export type AgentKind = 'antigravity' | 'codex' | 'dsh'

export type ScopeFilter = 'workspace' | 'all'
export type AgentFilter = 'all' | 'antigravity' | 'codex' | 'dsh'
export type PanelTab = 'context' | 'requests' | 'quotas' | 'overview'
export type OverviewPeriod = 'day' | 'week' | 'month'
export type RequestFilter = 'all' | 'cacheDrop' | 'compacted' | 'modelChanged'
export type DisplayCurrency = 'USD' | 'CNY'
export type AgentRunState = 'working' | 'waiting' | 'blocked' | 'done'

export interface TurnFlags {
  compacted: boolean
  cacheDrop: boolean
  modelChanged: boolean
}

export interface TurnTelemetry {
  index: number
  id: string
  timestampMs: number
  model: string
  shortModel: string
  uncachedInput: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  contextUsed: number
  contextWindow: number | null
  contextPercent: number | null
  kvHitPercent: number | null
  durationMs: number | null
  ttftMs: number | null
  tps: number | null
  costUsd: number | null
  cacheSavingsUsd: number | null
  flags: TurnFlags
}

export interface ContextCategoryChild {
  label: string
  tokens: number
  percent: number | null
}

export interface ContextCategory {
  key: string
  label: string
  tokens: number
  percent: number | null
  tone: 'cached' | 'uncached' | 'output' | 'free' | 'active'
  estimated: boolean
  children: ContextCategoryChild[]
}

export interface TokenTotals {
  uncachedInput: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
  total: number
  costUsd: number
  cacheSavingsUsd: number
  pricedTurns: number
  unpricedTurns: number
}

export interface SessionSummary {
  postCompact?: 'estimated' | 'pending'
  sessionKey: string
  sessionId: string
  agent: AgentKind
  title: string
  model: string
  shortModel: string
  cwd: string | null
  workspaceName: string
  branch: string | null
  terminalId: string | null
  running: boolean
  state: AgentRunState
  isAuxiliary: boolean
  sourceKind: 'orca' | 'external'
  updatedAt: number
  createdAt: number
  contextUsed: number
  contextWindow: number | null
  contextPercent: number | null
  latestKvHitPercent: number | null
  avgKvHitPercent: number | null
  latestTps: number | null
  avgTps: number | null
  latestTtftMs: number | null
  compactionCount: number
  cacheDropCount: number
  turnCount: number
  totalTokens: number
  costUsd: number
}

export type ChartTurn = Pick<TurnTelemetry, 'index' | 'contextPercent' | 'kvHitPercent' | 'tps' | 'flags'>

export interface SubagentView {
  key: string
  name: string
  summary: Pick<SessionSummary, 'postCompact' | 'state' | 'shortModel' | 'contextUsed' | 'contextWindow' | 'contextPercent' |
    'latestKvHitPercent' | 'latestTps' | 'turnCount' | 'latestTtftMs'> | null
  turns: ChartTurn[]
}

export interface SessionDetail {
  subagents: SubagentView[]
  summary: SessionSummary
  contextSource: 'sqlite' | 'codex-rollout' | 'transcript-estimate'
  contextCategories: ContextCategory[]
  totals: TokenTotals
  turnsTruncated: boolean
  turns: TurnTelemetry[]
}

export type PaceStatus = 'ahead' | 'on-track' | 'under'

export interface WeeklyPaceInfo {
  elapsedPercent: number
  deltaPercent: number
  status: PaceStatus
}

export interface QuotaBucketItem {
  id: string
  label: string
  group: string
  windowLabel: '5h' | '7d' | 'monthly'
  usedPercent: number
  remainingPercent: number
  resetsAt: number | null
  resetDescription: string | null
  pace: WeeklyPaceInfo | null
}

export interface QuotasSnapshot {
  dshMeter?: {
    reference: { total: number; currency: string; at: number } | null
    day: { date: string; calls: number; usd: number; cny: number | null } | null
  }
  antigravity: {
    status: 'ok' | 'unavailable' | 'error'
    accountLabel: string | null
    accountCount: number
    updatedAt: number | null
    error: string | null
    buckets: QuotaBucketItem[]
  }
  codex: {
    status: 'ok' | 'unavailable' | 'error'
    accountLabel: string | null
    planType: string | null
    resetCredits: number | null
    nextCreditExpiry: number | null
    updatedAt: number | null
    error: string | null
    buckets: QuotaBucketItem[]
  }
}

export interface ModelStatsRow {
  model: string
  shortModel: string
  agent: AgentKind
  requests: number
  totalTokens: number
  kvHitPercent: number | null
  costUsd: number
}

export interface AgentStatsRow {
  agent: AgentKind
  requests: number
  sessions: number
  uncachedInput: number
  cacheRead: number
  output: number
  totalTokens: number
  kvHitPercent: number | null
  costUsd: number
  cacheSavingsUsd: number
}

export interface PeriodStats {
  period: OverviewPeriod
  requests: number
  sessions: number
  uncachedInput: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  avgKvHitPercent: number | null
  costUsd: number
  cacheSavingsUsd: number
  byAgent: AgentStatsRow[]
  topModels: ModelStatsRow[]
}

export interface DailyActivityBucket {
  dateKey: string
  label: string
  agyTokens: number
  codexTokens: number
  dshTokens: number
  agyCostUsd: number
  codexCostUsd: number
  requests: number
}

export interface OverviewSnapshot {
  periods: Record<OverviewPeriod, PeriodStats>
  daily7d: DailyActivityBucket[]
  daily42d: DailyActivityBucket[]
}

export interface PowertoolsSettingsView {
  currency: DisplayCurrency
  usdToCnyRate: number
  contextWarnPercent: number
  contextDangerPercent: number
  kvDropThresholdPercent: number
  showStatusBarQuota: boolean
}

export interface WorkspaceMetaView {
  id: string | null
  name: string
  path: string | null
  branch: string | null
}

export interface PowertoolsSnapshot {
  focusedWorkspace: WorkspaceMetaView | null
  scope: ScopeFilter
  agentFilter: AgentFilter
  selectedSessionKey: string | null
  sessions: SessionSummary[]
  activeSession: SessionDetail | null
  quotas: QuotasSnapshot
  overview: OverviewSnapshot
  settings: PowertoolsSettingsView
  updatedAt: number
  loadingHistory: boolean
  scanWarning: string | null
}

export interface SnapshotQueryInput {
  selectedSessionKey?: string | null
  scope?: ScopeFilter
  agentFilter?: AgentFilter
  forceRefresh?: boolean
}

export interface ExportMarkdownResult {
  ok: boolean
  filename: string
  markdown: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'powertools.getSnapshot': {
      input: SnapshotQueryInput
      output: PowertoolsSnapshot
    }
    'powertools.refresh': {
      input: SnapshotQueryInput
      output: PowertoolsSnapshot
    }
    'powertools.focusTerminal': {
      input: { terminalId: string }
      output: { focused: boolean }
    }
    'powertools.exportMarkdown': {
      input: { sessionKey: string }
      output: ExportMarkdownResult
    }
  }

  interface PluginPanelEvents {
    'powertools.snapshot': PowertoolsSnapshot
  }
}
