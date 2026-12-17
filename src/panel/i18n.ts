import type { DisplayCurrency, PaceStatus } from '../protocol'

export type PanelLocale = 'zh-CN' | 'en'

export function resolvePanelLocale(orcaLocale: string | undefined): PanelLocale {
  const low = String(orcaLocale || '').toLowerCase()
  if (low.startsWith('zh')) return 'zh-CN'
  return 'en'
}

export interface PanelStrings {
  title: string
  refresh: string
  tabs: {
    context: string
    requests: string
    quotas: string
    overview: string
  }
  scopeWorkspace: string
  scopeAll: string
  filterAll: string
  filterAgy: string
  filterCodex: string
  focusTerminal: string
  exportMd: string
  exportSaveReady: string
  exportSaved: string
  exportCancelled: string
  exportFailed: string
  noSessionsTitle: string
  noSessionsHint: string
  switchToAll: string
  contextTitle: string
  kvHealthTitle: string
  latestKv: string
  avgKv: string
  compactions: string
  cacheDrops: string
  latestTps: string
  avgTps: string
  ttft: string
  compositionTitle: string
  estimatedBadge: string
  exactBadge: string
  sourceLabel: Record<'sqlite' | 'codex-rollout' | 'transcript-estimate', string>
  dualChartTitle: string
  dualChartLegendCtx: string
  dualChartLegendKv: string
  dualChartLegendDrop: string
  dualChartLegendCompact: string
  reqFilters: {
    all: string
    cacheDrop: string
    compacted: string
    modelChanged: string
  }
  reqEmpty: string
  flagCacheDrop: string
  flagCompacted: string
  flagModelChanged: string
  quotasRefresh: string
  quotasAgyTitle: string
  quotasCdxTitle: string
  quotasUnavailable: string
  usedLabel: string
  leftLabel: string
  resetsIn: (countdown: string) => string
  resetSoon: string
  paceLabel: Record<PaceStatus, (delta: number) => string>
  periods: {
    day: string
    week: string
    month: string
  }
  kpiRequests: string
  kpiTokens: string
  kpiAvgKv: string
  kpiCacheSaved: string
  kpiRefCost: string
  daily7dTitle: string
  byAgentTitle: string
  topModelsTitle: string
  offlineNote: string
}

const ZH_CN: PanelStrings = {
  title: 'TokenLens for Orca',
  refresh: '刷新',
  tabs: {
    context: '上下文 / KV',
    requests: '请求明细',
    quotas: '额度节奏',
    overview: '统计总览'
  },
  scopeWorkspace: '当前工作区',
  scopeAll: '全部对话',
  filterAll: '全部',
  filterAgy: 'AGY',
  filterCodex: 'Codex',
  focusTerminal: '跳转终端',
  exportMd: '导出 MD',
  exportSaveReady: '点击保存 .md',
  exportSaved: '已保存 MD',
  exportCancelled: '已取消保存',
  exportFailed: '导出失败',
  noSessionsTitle: '暂无可观测的 AGY / Codex / DSH 会话',
  noSessionsHint: '在工作区启动一次 Antigravity、Codex 或 DeepSeek Harness 对话，或切换到“全部对话”查看本机历史记录。',
  switchToAll: '查看全部对话',
  contextTitle: '上下文窗口水位',
  kvHealthTitle: 'KV 缓存与速率',
  latestKv: '本轮 KV 命中',
  avgKv: '会话均值',
  compactions: '压缩次数',
  cacheDrops: '短间隔掉缓存',
  latestTps: '最近 TPS',
  avgTps: '均速',
  ttft: '首字耗时',
  compositionTitle: '上下文构成拆解',
  estimatedBadge: '估算占比',
  exactBadge: '精确统计',
  sourceLabel: {
    sqlite: 'AGY 本地 SQLite 元数据',
    'codex-rollout': 'Codex Rollout 日志',
    'transcript-estimate': 'Transcript 对话日志'
  },
  dualChartTitle: '逐轮上下文、KV 与 TPS',
  dualChartLegendCtx: '上下文占比',
  dualChartLegendKv: 'KV 命中率',
  dualChartLegendDrop: '掉缓存告警',
  dualChartLegendCompact: '上下文压缩',
  reqFilters: {
    all: '全部',
    cacheDrop: '掉缓存',
    compacted: '压缩',
    modelChanged: '切模型'
  },
  reqEmpty: '当前筛选条件下没有匹配轮次',
  flagCacheDrop: '掉缓存',
  flagCompacted: '已压缩',
  flagModelChanged: '切模型',
  quotasRefresh: '刷新官方额度',
  quotasAgyTitle: 'Antigravity 额度池',
  quotasCdxTitle: 'Codex 额度窗口',
  quotasUnavailable: '暂未读取到额度数据（需先在 Orca 登录对应账号）',
  usedLabel: '已用',
  leftLabel: '剩余',
  resetsIn: (c) => `${c}后重置`,
  resetSoon: '即将重置',
  paceLabel: {
    ahead: (d) => `超前 ${d > 0 ? `+${d}` : d}%`,
    'on-track': (d) => `节奏均衡 (${d >= 0 ? `+${d}` : d}%)`,
    under: (d) => `余量充足 (${d}%)`
  },
  periods: {
    day: '今日',
    week: '近 7 天',
    month: '近 30 天'
  },
  kpiRequests: '请求轮次',
  kpiTokens: '总 Token',
  kpiAvgKv: '平均 KV 命中',
  kpiCacheSaved: '缓存节省参考',
  kpiRefCost: '参考费用',
  daily7dTitle: '近 7 天用量',
  byAgentTitle: '双引擎对比',
  topModelsTitle: '常用模型排行',
  offlineNote: '本地会话只读 · 额度来自 Orca 或日志 · 费用为估算值'
}

const EN: PanelStrings = {
  title: 'TokenLens for Orca',
  refresh: 'Refresh',
  tabs: {
    context: 'Context & KV',
    requests: 'Requests',
    quotas: 'Quotas',
    overview: 'Overview'
  },
  scopeWorkspace: 'Workspace',
  scopeAll: 'All Local',
  filterAll: 'All',
  filterAgy: 'AGY',
  filterCodex: 'Codex',
  focusTerminal: 'Focus terminal',
  exportMd: 'Export MD',
  exportSaveReady: 'Save .md file',
  exportSaved: 'Saved MD',
  exportCancelled: 'Cancelled',
  exportFailed: 'Export failed',
  noSessionsTitle: 'No AGY, Codex or DSH sessions found',
  noSessionsHint: 'Start an Antigravity, Codex or DeepSeek Harness conversation in this workspace, or switch to All Local.',
  switchToAll: 'Show All Local',
  contextTitle: 'Context Window',
  kvHealthTitle: 'KV Cache & Speed',
  latestKv: 'Latest KV Hit',
  avgKv: 'Session Avg',
  compactions: 'Compactions',
  cacheDrops: 'Cache Drops',
  latestTps: 'Latest TPS',
  avgTps: 'Avg',
  ttft: 'TTFT',
  compositionTitle: 'Context Composition',
  estimatedBadge: 'Est.',
  exactBadge: 'Exact',
  sourceLabel: {
    sqlite: 'AGY SQLite Metadata',
    'codex-rollout': 'Codex Rollout Log',
    'transcript-estimate': 'Transcript Log'
  },
  dualChartTitle: 'Context, KV & TPS per Turn',
  dualChartLegendCtx: 'Context %',
  dualChartLegendKv: 'KV Hit %',
  dualChartLegendDrop: 'Cache Drop',
  dualChartLegendCompact: 'Compacted',
  reqFilters: {
    all: 'All',
    cacheDrop: 'Cache Drop',
    compacted: 'Compacted',
    modelChanged: 'Model Switch'
  },
  reqEmpty: 'No turns match this filter',
  flagCacheDrop: 'Cache Drop',
  flagCompacted: 'Compacted',
  flagModelChanged: 'Model Switch',
  quotasRefresh: 'Refresh Quotas',
  quotasAgyTitle: 'Antigravity Pools',
  quotasCdxTitle: 'Codex Windows',
  quotasUnavailable: 'Quota data unavailable (sign in via Orca Accounts)',
  usedLabel: 'Used',
  leftLabel: 'Left',
  resetsIn: (c) => `Resets in ${c}`,
  resetSoon: 'Resetting soon',
  paceLabel: {
    ahead: (d) => `Ahead ${d > 0 ? `+${d}` : d}%`,
    'on-track': (d) => `On pace (${d >= 0 ? `+${d}` : d}%)`,
    under: (d) => `Under pace (${d}%)`
  },
  periods: {
    day: 'Today',
    week: '7 Days',
    month: '30 Days'
  },
  kpiRequests: 'Requests',
  kpiTokens: 'Total Tokens',
  kpiAvgKv: 'Avg KV Hit',
  kpiCacheSaved: 'Cache Saved',
  kpiRefCost: 'Ref Cost',
  daily7dTitle: '7-Day Token Volume',
  byAgentTitle: 'Engine Comparison',
  topModelsTitle: 'Top Models',
  offlineNote: 'Read-only session data · Quotas from Orca or logs · Estimated costs'
}

export function getStrings(locale: PanelLocale): PanelStrings {
  return locale === 'zh-CN' ? ZH_CN : EN
}

export function formatTokensShort(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) {
    const k = n / 1000
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}K`
  }
  const m = n / 1_000_000
  return `${m >= 100 ? Math.round(m) : m.toFixed(2).replace(/\.?0+$/, '')}M`
}

export function formatCost(usd: number, currency: DisplayCurrency, rate: number): string {
  const val = currency === 'CNY' ? usd * rate : usd
  const sym = currency === 'CNY' ? '¥' : '$'
  if (!Number.isFinite(val) || val <= 0) return `${sym}0.00`
  if (val < 0.01) return `${sym}${val.toFixed(4)}`
  if (val < 1) return `${sym}${val.toFixed(3)}`
  return `${sym}${val.toFixed(2)}`
}

export function formatCountdown(resetsAt: number | null, nowMs = Date.now()): string | null {
  if (!resetsAt || !Number.isFinite(resetsAt)) return null
  const diff = resetsAt - nowMs
  if (diff <= 60_000) return null
  const mins = Math.floor(diff / 60_000)
  const days = Math.floor(mins / 1440)
  const hours = Math.floor((mins % 1440) / 60)
  const remMins = mins % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${remMins}m`
  return `${remMins}m`
}
