import { firstDshOutput } from './dsh'
import { DshComposition } from './composition'
import { agyWeights, CodexComposition, type ContentWeights } from './composition'
import type { AgySqliteContext, AgySqliteGeneration, AgySqliteSnapshot } from './agy-sqlite'
import {
  estimateTurnCostAndSavings,
  formatShortModelName,
  lookupFallbackContextWindow,
  normalizeModelIdentity
} from './models'
import type {
  AgentKind,
  AgentRunState,
  ContextCategory,
  ContextCategoryChild,
  SessionSummary,
  TokenTotals,
  TurnTelemetry
} from './protocol'

export interface ParsedSessionRecord {
  postCompact?: SessionSummary['postCompact']
  parentKey?: string
  subagentName?: string
  childKeys?: string[]
  sessionKey: string
  sessionId: string
  agent: AgentKind
  title: string
  model: string
  shortModel: string
  cwd: string | null
  branch: string | null
  sourceFilePath: string
  sourceKindHint: 'orca' | 'external'
  state: AgentRunState
  isAuxiliary: boolean
  createdAt: number
  updatedAt: number
  contextUsed: number
  contextWindow: number | null
  contextPercent: number | null
  contextSource: 'sqlite' | 'codex-rollout' | 'transcript-estimate'
  contextCategories: ContextCategory[]
  compactionCount: number
  cacheDropCount: number
  latestKvHitPercent: number | null
  avgKvHitPercent: number | null
  latestTps: number | null
  avgTps: number | null
  latestTtftMs: number | null
  totals: TokenTotals
  turns: TurnTelemetry[]
}

const DEFAULT_KV_DROP_THRESHOLD_PP = 25
const SHORT_INTERVAL_MS = 300_000
const MIN_CONTEXT_FOR_DROP_CHECK = 10_000
const MIN_DURATION_MS = 150
const MAX_DURATION_MS = 600_000

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim())
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function asNonNegInt(raw: unknown): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function sanitizePromptPreview(raw: string): string {
  let text = raw.trim()
  if (!text) return ''
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  if (reqMatch?.[1]) {
    text = reqMatch[1].trim()
  }
  // Strip noisy IDE context headers if present
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim()
  text = text.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length > 72 ? `${text.slice(0, 71)}…` : text
}

function computeKvHitPercent(cacheRead: number, contextDenom: number): number | null {
  if (contextDenom <= 0) return null
  return round1(Math.max(0, Math.min(100, (cacheRead / contextDenom) * 100)))
}

function computeContextPercent(used: number, windowTokens: number | null): number | null {
  if (!windowTokens || windowTokens <= 0 || used < 0) return null
  return round1(Math.max(0, Math.min(100, (used / windowTokens) * 100)))
}

function computeTps(generatedOut: number, durationMs: number | null, minMs = MIN_DURATION_MS): number | null {
  if (generatedOut <= 0 || durationMs === null || durationMs < minMs || durationMs > MAX_DURATION_MS) {
    return null
  }
  return round1(generatedOut / (durationMs / 1000))
}

function apportionCounts(weights: readonly number[], targetTotal: number): number[] {
  const totalWeight = weights.reduce((sum, w) => sum + Math.max(0, w), 0)
  if (totalWeight <= 0 || targetTotal <= 0) return weights.map(() => 0)
  const exact = weights.map((w) => (targetTotal * Math.max(0, w)) / totalWeight)
  const counts = exact.map((v) => Math.floor(v))
  const order = exact
    .map((val, idx) => ({ idx, rem: val - counts[idx] }))
    .sort((a, b) => b.rem - a.rem)
  const remaining = targetTotal - counts.reduce((sum, c) => sum + c, 0)
  for (let i = 0; i < remaining; i++) {
    counts[order[i % order.length].idx] += 1
  }
  return counts
}

function mapSqliteCategoryTone(label: string): ContextCategory['tone'] {
  const low = label.toLowerCase()
  if (low.includes('skill')) return 'active'
  if (low.includes('system') || low.includes('instruction')) return 'cached'
  if (low.includes('tool')) return 'output'
  return 'uncached'
}

export function buildContextCategories(params: {
  agent: AgentKind
  contextUsed: number
  contextWindow: number | null
  weights?: ContentWeights
  sqliteContext: AgySqliteContext | null
}): { source: 'sqlite' | 'codex-rollout' | 'transcript-estimate'; categories: ContextCategory[] } {
  const { agent, contextUsed, sqliteContext } = params
  const categories: ContextCategory[] = []
  const pct = (tokens: number): number | null =>
    contextUsed > 0 ? round1((tokens / contextUsed) * 100) : null

  if (sqliteContext && sqliteContext.categories.length > 0 && contextUsed > 0) {
    const rawGroups: Array<{ key: string; label: string; tokens: number; tone: ContextCategory['tone']; children: AgySqliteContext['categories'][number]['children'] }> = []
    for (const group of sqliteContext.categories) {
      if (!group.label || group.tokens <= 0) continue
      if (group.label === 'System Prompt' && group.children.length > 0) {
        const skillChildren = group.children.filter((c) => c.label.toLowerCase() === 'skills' && c.tokens > 0)
        if (skillChildren.length > 0) {
          const skillSum = skillChildren.reduce((s, c) => s + c.tokens, 0)
          const restChildren = group.children.filter((c) => c.label.toLowerCase() !== 'skills')
          const restTokens = Math.max(0, group.tokens - skillSum)
          if (restTokens > 0) {
            rawGroups.push({
              key: group.key,
              label: group.label,
              tokens: restTokens,
              tone: 'cached',
              children: restChildren
            })
          }
          rawGroups.push({
            key: 'skills',
            label: 'Skills',
            tokens: skillSum,
            tone: 'active',
            children: []
          })
          continue
        }
      }
      rawGroups.push({
        key: group.key,
        label: group.label,
        tokens: group.tokens,
        tone: mapSqliteCategoryTone(group.label),
        children: group.children
      })
    }

    if (rawGroups.length > 0) {
      const apportioned = apportionCounts(
        rawGroups.map((g) => g.tokens),
        contextUsed
      )
      rawGroups.forEach((group, idx) => {
        const allocated = apportioned[idx]
        if (allocated <= 0) return
        let children: ContextCategoryChild[] = []
        if (group.children.length > 0) {
          const validChildren = group.children.filter(
            (c) => c.label.toLowerCase() !== group.label.toLowerCase() && c.tokens > 0
          )
          if (validChildren.length > 0) {
            const childCounts = apportionCounts(
              validChildren.map((c) => c.tokens),
              allocated
            )
            children = validChildren
              .map((c, cIdx) => ({
                label: c.label,
                tokens: childCounts[cIdx],
                percent: pct(childCounts[cIdx])
              }))
              .filter((c) => c.tokens > 0)
              .sort((a, b) => b.tokens - a.tokens)
          }
        }
        categories.push({
          key: group.key,
          label: group.label,
          tokens: allocated,
          percent: pct(allocated),
          tone: group.tone,
          estimated: true,
          children
        })
      })

      return { source: 'sqlite', categories }
    }
  }

  if (contextUsed > 0) {
    const w = params.weights ?? { chat: 0, tools: 0, skills: 0, system: 0 }
    const groups = [
      ['chat', 'Chat Messages', w.chat, 'uncached'],
      ['tools', 'Tools', w.tools, 'output'],
      ['skills', 'Skills', w.skills, 'active'],
      ['system', 'System Prompt', w.system, 'cached'],
      ['unknown', 'Unspecified', Math.max(0, contextUsed - w.chat - w.tools - w.skills - w.system), 'free']
    ] as const
    const counts = apportionCounts(groups.map(g => g[2]), contextUsed)
    groups.forEach(([key, label, , tone], i) => {
      const tokens = counts[i]
      if (tokens > 0) categories.push({ key, label, tokens, percent: pct(tokens), tone, estimated: true, children: [] })
    })
  }

  return {
    source: agent === 'codex' ? 'codex-rollout' : 'transcript-estimate',
    categories
  }
}

export function applyTurnDiagnostics(
  turns: TurnTelemetry[],
  explicitCompactionPositions: ReadonlySet<number>,
  kvDropThresholdPercent = DEFAULT_KV_DROP_THRESHOLD_PP
): { compactionCount: number; cacheDropCount: number } {
  let compactionCount = 0
  let cacheDropCount = 0

  for (let i = 0; i < turns.length; i++) {
    const curr = turns[i]
    const prev = i > 0 ? turns[i - 1] : null

    const explicitCompacted = explicitCompactionPositions.has(i)
    let heuristicCompacted = false
    if (
      prev &&
      prev.contextUsed >= 20_000 &&
      curr.contextUsed > 0 &&
      prev.contextUsed - curr.contextUsed >= 15_000 &&
      curr.contextUsed <= prev.contextUsed * 0.65
    ) {
      heuristicCompacted = true
    }

    const compacted = explicitCompacted || heuristicCompacted
    if (compacted) {
      curr.flags.compacted = true
      compactionCount += 1
    }

    if (prev) {
      const prevNorm = normalizeModelIdentity(prev.model)
      const currNorm = normalizeModelIdentity(curr.model)
      if (prevNorm && currNorm && prevNorm !== currNorm) {
        curr.flags.modelChanged = true
      }

      const dt = curr.timestampMs - prev.timestampMs
      if (
        !compacted &&
        dt >= 0 &&
        dt <= SHORT_INTERVAL_MS &&
        prev.contextUsed >= MIN_CONTEXT_FOR_DROP_CHECK &&
        prev.kvHitPercent !== null &&
        curr.kvHitPercent !== null
      ) {
        const hitDropPp = prev.kvHitPercent - curr.kvHitPercent
        const cacheReadDrop = prev.cacheRead > 0 && curr.cacheRead <= prev.cacheRead * 0.6
        if (hitDropPp >= kvDropThresholdPercent || (cacheReadDrop && hitDropPp >= 10)) {
          curr.flags.cacheDrop = true
          cacheDropCount += 1
        }
      }
    }
  }

  return { compactionCount, cacheDropCount }
}

function summarizeTurns(turns: readonly TurnTelemetry[]): {
  totals: TokenTotals
  avgKvHitPercent: number | null
  avgTps: number | null
} {
  let uncachedInput = 0
  let cacheRead = 0
  let cacheWrite = 0
  let output = 0
  let reasoning = 0
  let total = 0
  let costUsd = 0
  let cacheSavingsUsd = 0
  let pricedTurns = 0
  let unpricedTurns = 0

  let kvNumerator = 0
  let kvDenominator = 0
  let tpsOutSum = 0
  let tpsDurMsSum = 0

  for (const t of turns) {
    uncachedInput += t.uncachedInput
    cacheRead += t.cacheRead
    cacheWrite += t.cacheWrite
    output += t.output
    reasoning += t.reasoning
    total += t.totalTokens

    if (t.costUsd !== null) {
      costUsd += t.costUsd
      pricedTurns += 1
    } else if (t.totalTokens > 0) {
      unpricedTurns += 1
    }
    if (t.cacheSavingsUsd !== null) {
      cacheSavingsUsd += t.cacheSavingsUsd
    }

    const turnCtx = t.contextUsed
    if (turnCtx > 0) {
      kvNumerator += t.cacheRead
      kvDenominator += turnCtx
    }

    if (t.tps !== null && t.durationMs !== null && t.durationMs > 0) {
      tpsOutSum += t.output + t.reasoning
      tpsDurMsSum += t.durationMs
    }
  }

  const avgKvHitPercent = kvDenominator > 0 ? round1((kvNumerator / kvDenominator) * 100) : null
  const avgTps =
    tpsOutSum > 0 && tpsDurMsSum > 0 ? round1(tpsOutSum / (tpsDurMsSum / 1000)) : null

  return {
    totals: {
      uncachedInput,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
      total,
      costUsd: Math.round(costUsd * 10_000) / 10_000,
      cacheSavingsUsd: Math.round(cacheSavingsUsd * 10_000) / 10_000,
      pricedTurns,
      unpricedTurns
    },
    avgKvHitPercent,
    avgTps
  }
}

function isInternalHelperPrompt(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  return (
    t.startsWith('Summarize this conversation') ||
    t.startsWith('Generate a concise title') ||
    t.includes('You are judging one planned coding-agent action.')
  )
}

function extractAgyTitleAndCwd(content: string): { title: string | null; cwd: string | null } {
  const title = sanitizePromptPreview(content) || null
  const cwdMatch =
    content.match(/Command Working Directory:\s*([^\r\n]+)/) ||
    content.match(/Original working directory:\s*([^\r\n]+)/) ||
    content.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/)
  const cwd = cwdMatch?.[1]?.trim() || null
  return { title, cwd }
}

/**
 * Parses an Antigravity `.system_generated/logs/transcript.jsonl` file and optionally
 * merges read-only SQLite `gen_metadata` + `steps` checkpoint/timing insights.
 */
export function parseAntigravityTranscript(content: string, options: AgyOptions): ParsedSessionRecord | null {
  return mergeAgySteps(parseAgySteps(content), options)
}

interface AgyOptions {
  sessionId: string
  mtimeMs: number
  sourceFilePath: string
  sqliteData?: AgySqliteSnapshot | null
  kvDropThresholdPercent?: number
}

export function parseAgySteps(content: string) {
  const rawLines = content.split(/\r?\n/)
  const parsedSteps: Array<{ stepIndex: number; obj: Record<string, unknown> }> = []
  let lastIndexedPos = -1

  for (const line of rawLines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
    } catch {
      continue
    }
    const idx =
      typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
        ? obj.step_index
        : null
    if (idx !== null && idx >= 0) {
      // Reused step_index truncates the superseded branch suffix.
      while (lastIndexedPos >= 0 && parsedSteps[lastIndexedPos].stepIndex >= idx) {
        parsedSteps.length = lastIndexedPos
        lastIndexedPos -= 1
        while (lastIndexedPos >= 0 && parsedSteps[lastIndexedPos].stepIndex < 0) {
          lastIndexedPos -= 1
        }
      }
      lastIndexedPos = parsedSteps.length
    }
    // Retain only fields needed to rebuild telemetry and content estimates.
    const { type, status, created_at, content: text, tool_calls, model, input_tokens, cache_read_tokens,
      cache_write_tokens, output_tokens, thoughts_tokens, reasoning_tokens } = obj
    parsedSteps.push({ stepIndex: idx ?? -1, obj: {
      type, status, created_at, content: text, tool_calls, model, input_tokens, cache_read_tokens,
      cache_write_tokens, output_tokens, thoughts_tokens, reasoning_tokens
    } })
  }

  return parsedSteps
}

// SQLite timings and context metadata can arrive after the corresponding log entry.
export function mergeAgySteps(parsedSteps: ReturnType<typeof parseAgySteps>, options: AgyOptions): ParsedSessionRecord | null {
  if (parsedSteps.length === 0) return null

  const sqlite = options.sqliteData ?? null
  const stepToGen = new Map<number, AgySqliteGeneration>()
  let latestSqliteContextGen: AgySqliteGeneration | null = null
  if (sqlite) {
    for (const g of sqlite.generations) {
      for (const si of g.stepIndices) {
        stepToGen.set(si, g)
      }
      if (g.context && g.context.maxTokens > 0) {
        latestSqliteContextGen = g
      }
    }
  }

  const compactionSet = new Set<number>(sqlite?.compactionSteps ?? [])
  // A completed transcript checkpoint can arrive before the next SQLite refresh.
  for (const { stepIndex, obj } of parsedSteps) {
    if (obj.type !== 'CHECKPOINT' || stepIndex < 0) continue
    if (obj.status === 'DONE' && (asNonNegInt(obj.output_tokens) || compactionSet.has(stepIndex))) {
      compactionSet.add(stepIndex)
    } else if (obj.status && obj.status !== 'DONE') {
      compactionSet.delete(stepIndex)
    }
  }
  const stepCreatedMs = new Map<number, number>()
  let createdAt = 0
  let updatedAt = 0
  let title: string | null = null
  let cwd: string | null = sqlite?.workspacePath ?? null
  let state: AgentRunState = 'done'
  const childKeys = new Set<string>()
  let pendingChildren = 0
  let isAuxiliary = false
  let maxStepSeen = -1
  let latestModel = ''

  // First pass: collect step timestamps and metadata
  for (let i = 0; i < parsedSteps.length; i++) {
    const { stepIndex, obj } = parsedSteps[i]
    const tsMs = parseIsoMs(obj.created_at)
    if (tsMs) {
      if (createdAt === 0 || tsMs < createdAt) createdAt = tsMs
      if (tsMs > updatedAt) updatedAt = tsMs
      if (stepIndex >= 0) stepCreatedMs.set(stepIndex, tsMs)
    }

    const stepType = String(obj.type || '')
    const stepStatus = String(obj.status || '')

    if (stepIndex >= maxStepSeen) {
      maxStepSeen = stepIndex
      if (stepType === 'CHECKPOINT' && stepStatus === 'DONE') {
        state = 'done'
      } else if (stepType === 'USER_INPUT') {
        state = 'working'
      } else if (stepType === 'ERROR_MESSAGE' && stepStatus === 'DONE') {
        state = 'done'
      } else if (stepType === 'PLANNER_RESPONSE') {
        const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
        const asksUser = toolCalls.some((tc) => {
          if (!tc || typeof tc !== 'object') return false
          const name = String((tc as { name?: unknown }).name || '')
          return name === 'ask_question' || name.endsWith(':ask_question')
        })
        if (asksUser) {
          state = 'waiting'
        } else if (
          toolCalls.length === 0 &&
          (stepStatus === 'DONE' || stepStatus === 'ERROR' || stepStatus === 'CANCELED')
        ) {
          state = 'done'
        } else {
          state = 'working'
        }
      } else {
        state = 'working'
      }
    }

    // Only accept explicit tool creation results, never arbitrary conversation references.
    if (stepType === 'PLANNER_RESPONSE') {
      pendingChildren = Array.isArray(obj.tool_calls)
        ? obj.tool_calls.filter(call => call?.name === 'invoke_subagent').length : 0
    } else if (pendingChildren && stepType === 'GENERIC' && typeof obj.content === 'string') {
      const id = obj.content.match(/(?:^|\n)Created the following subagent:\s*\{\s*"conversationId":\s*"([a-f0-9-]{36})"/i)?.[1]
      if (id && id !== options.sessionId) {
        childKeys.add('antigravity:' + id)
        pendingChildren--
      }
    }

    if (stepType === 'USER_INPUT') {
      const text = typeof obj.content === 'string' ? obj.content : ''
      if (stepIndex === 0 && isInternalHelperPrompt(text)) {
        isAuxiliary = true
      }
      const extracted = extractAgyTitleAndCwd(text)
      if (!title && extracted.title) title = extracted.title
      if (!cwd && extracted.cwd) cwd = extracted.cwd
    }
  }

  let lastPlanner = -1
  // Second pass: build per-turn telemetry from PLANNER_RESPONSE steps
  const turns: TurnTelemetry[] = []
  const explicitCompactionPositions = new Set<number>()
  let pendingCompaction = false
  let checkpointCount = 0
  let summaryTokens = 0
  let lastCheckpoint = -1

  for (let i = 0; i < parsedSteps.length; i++) {
    const { stepIndex, obj } = parsedSteps[i]
    if (stepIndex >= 0 && compactionSet.has(stepIndex)) {
      pendingCompaction = true
      lastCheckpoint = stepIndex
      checkpointCount++
      summaryTokens = asNonNegInt(obj.output_tokens)
    }

    const stepType = String(obj.type || '')
    if (stepType !== 'PLANNER_RESPONSE') continue

    // Antigravity: input_tokens is UNCACHED; cache_read_tokens is CACHED
    const uncachedInput = asNonNegInt(obj.input_tokens)
    const cacheRead = asNonNegInt(obj.cache_read_tokens)
    const cacheWrite = asNonNegInt(obj.cache_write_tokens)
    const output = asNonNegInt(obj.output_tokens)
    const reasoning = asNonNegInt(obj.thoughts_tokens ?? obj.reasoning_tokens)
    const totalTokens = uncachedInput + cacheRead + cacheWrite + output + reasoning
    if (totalTokens <= 0) continue

    lastPlanner = i
    const sqliteGen = stepIndex >= 0 ? stepToGen.get(stepIndex) : undefined
    const rawModel =
      (typeof obj.model === 'string' && obj.model.trim()) ||
      sqliteGen?.responseModel ||
      sqliteGen?.modelName ||
      latestModel ||
      'antigravity'
    latestModel = rawModel

    const startMs = parseIsoMs(obj.created_at) ?? sqlite?.stepTimings.get(stepIndex)?.createdMs ?? options.mtimeMs
    let completionMs = startMs
    let durationMs: number | null = null
    let ttftMs: number | null = sqliteGen?.ttftMs ?? null

    if (sqliteGen?.streamingMs && sqliteGen.streamingMs >= 100) {
      durationMs = Math.round(sqliteGen.streamingMs)
    } else if (stepIndex >= 0) {
      // Find earliest subsequent step timestamp as completion boundary
      let nextTs: number | null = null
      for (let look = stepIndex + 1; look <= stepIndex + 8; look++) {
        const cand = stepCreatedMs.get(look) ?? sqlite?.stepTimings.get(look)?.createdMs
        if (cand && cand > startMs) {
          nextTs = cand
          break
        }
      }
      if (nextTs !== null) {
        completionMs = nextTs
        const delta = nextTs - startMs
        const minSpan = startMs % 1000 === 0 && nextTs % 1000 === 0 ? 2000 : 200
        if (delta >= minSpan && delta <= MAX_DURATION_MS) {
          durationMs = delta
        }
      } else if (i === parsedSteps.length - 1 && options.mtimeMs > startMs) {
        const delta = options.mtimeMs - startMs
        if (delta >= 2000 && delta <= MAX_DURATION_MS) {
          durationMs = delta
          completionMs = options.mtimeMs
        }
      }
    }

    const contextUsed = uncachedInput + cacheRead + cacheWrite
    const contextWindow =
      sqliteGen?.context?.maxTokens && sqliteGen.context.maxTokens >= contextUsed
        ? sqliteGen.context.maxTokens
        : lookupFallbackContextWindow(rawModel, 'antigravity')
    const generatedOut = output + reasoning
    const tps = computeTps(generatedOut, durationMs, 100)
    const { costUsd, cacheSavingsUsd } = estimateTurnCostAndSavings({
      model: rawModel,
      uncachedInput,
      cacheRead,
      cacheWrite,
      output,
      reasoning
    })

    const turnIdx = turns.length
    if (pendingCompaction) {
      explicitCompactionPositions.add(turnIdx)
      pendingCompaction = false
    }

    turns.push({
      index: turnIdx + 1,
      id: stepIndex >= 0 ? `ag-${stepIndex}` : `ag-${turnIdx + 1}`,
      timestampMs: completionMs,
      model: rawModel,
      shortModel: formatShortModelName(rawModel),
      uncachedInput,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
      totalTokens,
      contextUsed,
      contextWindow,
      contextPercent: computeContextPercent(contextUsed, contextWindow),
      kvHitPercent: computeKvHitPercent(cacheRead, contextUsed),
      durationMs,
      ttftMs: ttftMs !== null ? Math.round(ttftMs) : null,
      tps,
      costUsd,
      cacheSavingsUsd,
      flags: {
        compacted: false,
        cacheDrop: false,
        modelChanged: false
      }
    })
  }

  if (turns.length === 0) return null

  const { compactionCount, cacheDropCount } = applyTurnDiagnostics(
    turns,
    explicitCompactionPositions,
    options.kvDropThresholdPercent ?? DEFAULT_KV_DROP_THRESHOLD_PP
  )
  const { totals, avgKvHitPercent, avgTps } = summarizeTurns(turns)
  const latestTurn = turns[turns.length - 1]

  const normPath = options.sourceFilePath.replace(/\\/g, '/').toLowerCase()
  const sourceKindHint: 'orca' | 'external' =
    normPath.includes('/orca/') || normPath.includes('/agy-sessions/') || normPath.includes('/antigravity-chat/')
      ? 'orca'
      : 'external'

  const effectiveContextWindow =
    latestSqliteContextGen?.context?.maxTokens &&
    latestSqliteContextGen.context.maxTokens >= latestTurn.contextUsed
      ? latestSqliteContextGen.context.maxTokens
      : latestTurn.contextWindow

  // A checkpoint is a boundary, not an inference. Preserve request counts, TPS, KV and costs.
  let contextUsed = latestTurn.contextUsed
  let postCompact: SessionSummary['postCompact']
  let composition = latestSqliteContextGen?.context ?? null
  if (!pendingCompaction && lastCheckpoint >= 0 &&
      !latestSqliteContextGen?.stepIndices.some(i => i >= lastCheckpoint)) {
    // The transcript may have advanced while SQLite is still showing pre-compact categories.
    composition = null
  }
  if (pendingCompaction) {
    const fixed = composition?.categories.filter(c => c.tokens > 0 &&
      ['System Prompt', 'Tools', 'Mcp Tools', 'Skills', 'Rules', 'Plugins', 'Subagents'].includes(c.label)) ?? []
    const estimate = summaryTokens + fixed.reduce((total, group) => total + group.tokens, 0)
    if (composition && summaryTokens && fixed.length && estimate < contextUsed) {
      postCompact = 'estimated'
      contextUsed = estimate
      composition = { ...composition, usedTokens: estimate, categories: [...fixed,
        { key: 'chat', label: 'Chat Messages', tokens: summaryTokens, children: [] }] }
    } else {
      postCompact = 'pending'
      contextUsed = 0
      composition = null
    }
  }
  const { source: contextSource, categories: contextCategories } = buildContextCategories({
    agent: 'antigravity',
    contextUsed,
    contextWindow: effectiveContextWindow,
    weights: composition?.categories.length || postCompact ? undefined : agyWeights(parsedSteps, lastPlanner, compactionSet),
    sqliteContext: composition
  })

  return {
    sessionKey: `antigravity:${options.sessionId}`,
    sessionId: options.sessionId,
    agent: 'antigravity',
    title: title || `AGY ${options.sessionId.slice(0, 8)}`,
    model: latestTurn.model,
    shortModel: latestTurn.shortModel,
    cwd,
    branch: sqlite?.recordedBranch ?? null,
    sourceFilePath: options.sourceFilePath,
    sourceKindHint,
    state,
    isAuxiliary,
    childKeys: [...childKeys],
    createdAt: createdAt || options.mtimeMs,
    updatedAt: updatedAt || options.mtimeMs,
    postCompact,
    contextUsed,
    contextWindow: effectiveContextWindow,
    contextPercent: postCompact === 'pending' ? null : computeContextPercent(contextUsed, effectiveContextWindow),
    contextSource,
    contextCategories,
    latestKvHitPercent: latestTurn.kvHitPercent,
    avgKvHitPercent,
    latestTps: latestTurn.tps,
    avgTps,
    latestTtftMs: latestTurn.ttftMs,
    compactionCount: compactionCount + checkpointCount - explicitCompactionPositions.size,
    cacheDropCount,
    totals,
    turns
  }
}

export interface CodexExtractedRateLimits {
  updatedAt: number
  planType: string | null
  session: { usedPercent: number; windowMinutes: number; resetsAt: number | null } | null
  weekly: { usedPercent: number; windowMinutes: number; resetsAt: number | null } | null
}

interface CodexOptions {
  fallbackSessionId: string
  mtimeMs: number
  sourceFilePath: string
  kvDropThresholdPercent?: number
}

interface CodexResult {
  record: ParsedSessionRecord | null
  rateLimits: CodexExtractedRateLimits | null
}

export function parseCodexRollout(content: string, options: CodexOptions): CodexResult {
  return createCodexParser(options)(content, options.mtimeMs)
}

// Retain metadata and telemetry between appends, never the JSONL text.
export function createCodexParser(options: CodexOptions) {
  let parentKey: string | undefined
  let subagentName: string | undefined
  let sessionId = options.fallbackSessionId
  let cwd: string | null = null
  let branch: string | null = null
  let title: string | null = null
  let originator = ''
  let isAuxiliary = false
  let state: AgentRunState = 'done'
  let latestModel = ''
  let modelContextWindow: number | null = null
  let createdAt = 0
  let updatedAt = 0
  let lastInferenceStartMs: number | null = null
  let lastCumulativeTotal: number | null = null
  let latestRateLimits: CodexExtractedRateLimits | null = null

  let turns: TurnTelemetry[] = []
  const explicitCompactionPositions = new Set<number>()
  let pendingCompaction = false

  const composition = new CodexComposition()
  let sawCompacted = false

  return function append(content: string, mtimeMs: number): CodexResult {
    // task_complete can update a previously published turn's timing.
    turns = turns.slice()
    const last = turns.at(-1)
    if (last) turns[turns.length - 1] = { ...last, flags: { ...last.flags } }
    const lines = content.split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
      } catch {
        continue
      }

      const topType = String(obj.type || '')
      const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : {}) as Record<string, unknown>
      const tsMs = parseIsoMs(obj.timestamp)
      if (tsMs) {
        if (createdAt === 0 || tsMs < createdAt) createdAt = tsMs
        if (tsMs > updatedAt) updatedAt = tsMs
      }

      if (topType === 'compacted') {
        composition.compact(payload)
        sawCompacted = true
        pendingCompaction = true
        continue
      }
      if (topType === 'session_meta') {
        composition.instructions(payload.base_instructions)
        if (typeof payload.id === 'string' && payload.id.trim()) {
          sessionId = payload.id.trim()
        } else if (typeof payload.session_id === 'string' && payload.session_id.trim()) {
          sessionId = payload.session_id.trim()
        }
        if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
          cwd = payload.cwd.trim()
        }
        if (typeof payload.originator === 'string') {
          originator = payload.originator.trim()
        }
        const threadSource = typeof payload.thread_source === 'string' ? payload.thread_source.trim() : ''
        const srcObj = payload.source && typeof payload.source === 'object' ? (payload.source as Record<string, unknown>) : null
        const subObj = srcObj?.subagent && typeof srcObj.subagent === 'object' ? (srcObj.subagent as Record<string, unknown>) : null
        const spawn = subObj?.thread_spawn as Record<string, unknown> | undefined
        if (typeof spawn?.parent_thread_id === 'string' && spawn.parent_thread_id && spawn.parent_thread_id !== sessionId) {
          parentKey = 'codex:' + spawn.parent_thread_id
          const name = spawn.agent_nickname || spawn.agent_role || spawn.agent_type
          if (typeof name === 'string') subagentName = name.slice(0, 80)
        }
        if (
          threadSource === 'guardian_review' ||
          threadSource === 'memory_consolidation' ||
          subObj?.other === 'guardian' ||
          srcObj?.kind === 'guardian_review'
        ) {
          isAuxiliary = true
        }
        const gitObj = payload.git && typeof payload.git === 'object' ? (payload.git as Record<string, unknown>) : null
        if (gitObj && typeof gitObj.branch === 'string' && gitObj.branch.trim()) {
          branch = gitObj.branch.trim()
        }
        continue
      }

      if (topType === 'turn_context') {
        if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
          cwd = payload.cwd.trim()
        }
        if (typeof payload.model === 'string' && payload.model.trim()) {
          latestModel = payload.model.trim()
        }
        if (tsMs) lastInferenceStartMs = tsMs
        continue
      }

      if (topType === 'token_usage_record') {
        composition.capture()
        if (typeof payload.model === 'string' && payload.model.trim()) {
          latestModel = payload.model.trim()
        }
        continue
      }

      if (topType === 'response_item') {
        composition.item(payload)
        if (payload.type === 'message' && payload.role === 'user') {
          const contentItems = Array.isArray(payload.content) ? payload.content : []
          const text = contentItems
            .map((item) => {
              if (typeof item === 'string') return item
              if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
                return String((item as { text: string }).text)
              }
              return ''
            })
            .join('\n')
            .trim()
          if (turns.length === 0 && isInternalHelperPrompt(text)) {
            isAuxiliary = true
          }
          if (
            !title &&
            text &&
            !text.startsWith('# AGENTS.md') &&
            !text.startsWith('<environment_context>') &&
            !text.startsWith('<permissions instructions>')
          ) {
            const preview = sanitizePromptPreview(text)
            if (preview) title = preview
          }
          state = 'working'
        } else if (payload.type === 'message' && payload.role === 'assistant') {
          if (payload.phase === 'final_answer') state = 'done'
        } else if (payload.type === 'function_call') {
          state = String(payload.name || '') === 'request_user_input' ? 'waiting' : 'working'
        } else if (payload.type === 'function_call_output') {
          if (tsMs) lastInferenceStartMs = tsMs
          state = 'working'
        }
        continue
      }

      if (topType === 'event_msg') {
        const evType = String(payload.type || '')
        if (evType === 'context_compacted') {
          if (!sawCompacted) composition.compact(payload)
          sawCompacted = false
          pendingCompaction = true
          continue
        }
        if (evType === 'task_started') {
          if (tsMs) lastInferenceStartMs = tsMs
          const win = Number(payload.model_context_window)
          if (Number.isFinite(win) && win >= 1024) {
            modelContextWindow = Math.round(win)
          }
          state = 'working'
          continue
        }
        if (evType === 'user_message') {
          if (tsMs) lastInferenceStartMs = tsMs
          const msgText = typeof payload.message === 'string' ? payload.message : ''
          if (turns.length === 0 && isInternalHelperPrompt(msgText)) isAuxiliary = true
          if (!title && msgText) {
            const preview = sanitizePromptPreview(msgText)
            if (preview) title = preview
          }
          state = 'working'
          continue
        }
        if (evType === 'task_complete' || evType === 'turn_aborted') {
          state = 'done'
          const dur = Number(payload.duration_ms)
          const ttft = Number(payload.time_to_first_token_ms)
          const lastTurn = turns[turns.length - 1]
          if (lastTurn && Number.isFinite(dur) && dur > 0) {
            const validTtft = Number.isFinite(ttft) && ttft >= 0 ? Math.round(ttft) : null
            const streamDur =
              validTtft !== null && dur > validTtft + 100 ? Math.round(dur - validTtft) : Math.round(dur)
            lastTurn.ttftMs = validTtft
            lastTurn.durationMs = streamDur
            lastTurn.tps = computeTps(lastTurn.output + lastTurn.reasoning, streamDur)
          }
          continue
        }
        if (evType === 'token_count') {
          const rl = payload.rate_limits as Record<string, unknown> | undefined
          if (rl && typeof rl === 'object') {
            const primary = rl.primary as Record<string, unknown> | undefined
            const secondary = rl.secondary as Record<string, unknown> | undefined
            latestRateLimits = {
              updatedAt: tsMs ?? mtimeMs,
              planType: typeof rl.plan_type === 'string' ? rl.plan_type : null,
              session:
                primary && typeof primary.used_percent === 'number'
                  ? {
                      usedPercent: round1(primary.used_percent),
                      windowMinutes: Number(primary.window_minutes) || 300,
                      resetsAt: parseIsoMs(primary.resets_at)
                    }
                  : null,
              weekly:
                secondary && typeof secondary.used_percent === 'number'
                  ? {
                      usedPercent: round1(secondary.used_percent),
                      windowMinutes: Number(secondary.window_minutes) || 10080,
                      resetsAt: parseIsoMs(secondary.resets_at)
                    }
                  : null
            }
          }

          const info = payload.info as Record<string, unknown> | null
          if (!info || typeof info !== 'object') continue

          const win = Number(info.model_context_window)
          if (Number.isFinite(win) && win >= 1024) {
            modelContextWindow = Math.round(win)
          }

          const totalUsage = info.total_token_usage as Record<string, unknown> | undefined
          const cumulativeTotal = Number(totalUsage?.total_tokens)
          if (Number.isFinite(cumulativeTotal) && cumulativeTotal > 0) {
            if (lastCumulativeTotal === cumulativeTotal) continue
            lastCumulativeTotal = cumulativeTotal
          }

          const last = info.last_token_usage as Record<string, unknown> | undefined
          if (!last || typeof last !== 'object') continue

          // OpenAI / Codex `input_tokens` INCLUDES `cached_input_tokens`.
          const rawInput = asNonNegInt(last.input_tokens)
          const cacheRead = asNonNegInt(last.cached_input_tokens)
          const cacheWrite = asNonNegInt(last.cache_write_input_tokens)
          const uncachedInput = Math.max(0, rawInput - cacheRead)

          const rawOutput = asNonNegInt(last.output_tokens)
          const reasoning = asNonNegInt(last.reasoning_output_tokens)
          const includesReasoning = info.last_usage_includes_reasoning !== false
          const nonReasoningOutput = includesReasoning ? Math.max(0, rawOutput - reasoning) : rawOutput
          const generatedOut = nonReasoningOutput + reasoning

          const totalTokens = uncachedInput + cacheRead + cacheWrite + generatedOut
          if (totalTokens <= 0) continue

          composition.commit()
          sawCompacted = false
          const endMs = tsMs ?? (updatedAt || mtimeMs)
          const rawDelta =
            lastInferenceStartMs !== null && endMs >= lastInferenceStartMs ? endMs - lastInferenceStartMs : null
          const durationMs =
            rawDelta !== null && rawDelta >= MIN_DURATION_MS && rawDelta <= MAX_DURATION_MS ? rawDelta : null

          const modelName = latestModel || 'codex'
          const effectiveWindow =
            modelContextWindow ?? lookupFallbackContextWindow(modelName, 'codex')
          const contextUsed = rawInput + cacheWrite
          const tps = computeTps(generatedOut, durationMs)
          const { costUsd, cacheSavingsUsd } = estimateTurnCostAndSavings({
            model: modelName,
            uncachedInput,
            cacheRead,
            cacheWrite,
            output: nonReasoningOutput,
            reasoning
          })

          const turnIdx = turns.length
          if (pendingCompaction) {
            explicitCompactionPositions.add(turnIdx)
            pendingCompaction = false
          }

          turns.push({
            index: turnIdx + 1,
            id: `cdx-${turnIdx + 1}`,
            timestampMs: endMs,
            model: modelName,
            shortModel: formatShortModelName(modelName),
            uncachedInput,
            cacheRead,
            cacheWrite,
            output: nonReasoningOutput,
            reasoning,
            totalTokens,
            contextUsed,
            contextWindow: effectiveWindow,
            contextPercent: computeContextPercent(contextUsed, effectiveWindow),
            kvHitPercent: computeKvHitPercent(cacheRead, contextUsed),
            durationMs,
            ttftMs: null,
            tps,
            costUsd,
            cacheSavingsUsd,
            flags: {
              compacted: false,
              cacheDrop: false,
              modelChanged: false
            }
          })

          lastInferenceStartMs = endMs
        }
      }
    }

    if (turns.length === 0) {
      return { record: null, rateLimits: latestRateLimits }
    }

    const { compactionCount, cacheDropCount } = applyTurnDiagnostics(
      turns,
      explicitCompactionPositions,
      options.kvDropThresholdPercent ?? DEFAULT_KV_DROP_THRESHOLD_PP
    )
    const { totals, avgKvHitPercent, avgTps } = summarizeTurns(turns)
    const latestTurn = turns[turns.length - 1]

    const normPath = options.sourceFilePath.replace(/\\/g, '/').toLowerCase()
    const sourceKindHint: 'orca' | 'external' =
      normPath.includes('/codex-runtime-home/') ||
      normPath.includes('/codex-accounts/') ||
      originator.toLowerCase().includes('orca')
        ? 'orca'
        : 'external'

    const effectiveWindow = latestTurn.contextWindow ?? modelContextWindow
    const { source: contextSource, categories: contextCategories } = buildContextCategories({
      agent: 'codex',
      contextUsed: latestTurn.contextUsed,
      contextWindow: effectiveWindow,
      weights: composition.latest,
      sqliteContext: null
    })

    return {
      rateLimits: latestRateLimits,
      record: {
        sessionKey: `codex:${sessionId}`,
        sessionId,
        agent: 'codex',
        title: title || (isAuxiliary ? `Codex Guardian (${sessionId.slice(0, 6)})` : `Codex ${sessionId.slice(0, 8)}`),
        model: latestTurn.model,
        shortModel: latestTurn.shortModel,
        cwd,
        branch,
        sourceFilePath: options.sourceFilePath,
        sourceKindHint,
        state,
        isAuxiliary,
        parentKey, subagentName,
        createdAt: createdAt || mtimeMs,
        updatedAt: updatedAt || mtimeMs,
        contextUsed: latestTurn.contextUsed,
        contextWindow: effectiveWindow,
        contextPercent: computeContextPercent(latestTurn.contextUsed, effectiveWindow),
        contextSource,
        contextCategories,
        latestKvHitPercent: latestTurn.kvHitPercent,
        avgKvHitPercent,
        latestTps: latestTurn.tps,
        avgTps,
        latestTtftMs: latestTurn.ttftMs,
        compactionCount,
        cacheDropCount,
        totals,
        turns
      }
    }
  }
}

export function toSessionSummary(
  record: ParsedSessionRecord,
  overrides?: {
    workspaceName?: string
    branch?: string | null
    terminalId?: string | null
    running?: boolean
    state?: AgentRunState
    title?: string
    sourceKind?: 'orca' | 'external'
  }
): SessionSummary {
  return {
    sessionKey: record.sessionKey,
    sessionId: record.sessionId,
    agent: record.agent,
    title: overrides?.title || record.title,
    model: record.model,
    shortModel: record.shortModel,
    cwd: record.cwd,
    workspaceName: overrides?.workspaceName ?? (record.cwd ? record.cwd.split(/[\\/]/).filter(Boolean).pop() || record.cwd : 'Unknown'),
    branch: overrides?.branch !== undefined ? overrides.branch : record.branch,
    terminalId: overrides?.terminalId ?? null,
    running: Boolean(overrides?.running),
    state: overrides?.state ?? record.state,
    isAuxiliary: record.isAuxiliary,
    sourceKind: overrides?.sourceKind ?? record.sourceKindHint,
    updatedAt: record.updatedAt,
    createdAt: record.createdAt,
    postCompact: record.postCompact,
    contextUsed: record.contextUsed,
    contextWindow: record.contextWindow,
    contextPercent: record.contextPercent,
    latestKvHitPercent: record.latestKvHitPercent,
    avgKvHitPercent: record.avgKvHitPercent,
    latestTps: record.latestTps,
    avgTps: record.avgTps,
    latestTtftMs: record.latestTtftMs,
    compactionCount: record.compactionCount,
    cacheDropCount: record.cacheDropCount,
    turnCount: record.turns.length,
    totalTokens: record.totals.total,
    costUsd: record.totals.costUsd
  }
}

function cleanUserTextForMarkdown(raw: string): string {
  const reqMatch = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  if (reqMatch?.[1]) return reqMatch[1].trim()
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim()
}

/**
 * Converts an Antigravity or Codex local transcript into clean Markdown for export.
 */
export function exportSessionMarkdown(record: ParsedSessionRecord, content: string): string {
  const lines = content.split(/\r?\n/)
  const out: string[] = [
    `# ${record.title}`,
    '',
    `- **Engine**: ${record.agent === 'dsh' ? 'DeepSeek Harness' : record.agent === 'antigravity' ? 'Antigravity' : 'Codex'}`,
    `- **Session ID**: \`${record.sessionId}\``,
    `- **Model**: \`${record.model}\``,
    `- **Context**: ${record.postCompact === 'pending' ? '--' : (record.postCompact ? '≈' : '') + record.contextUsed.toLocaleString()}${record.contextWindow ? ` / ${record.contextWindow.toLocaleString()} (${record.contextPercent ?? "--"}%)` : ''}`,
    `- **Avg KV Hit**: ${record.avgKvHitPercent !== null ? `${record.avgKvHitPercent}%` : '--'} · **Compactions**: ${record.compactionCount} · **Cache Drops**: ${record.cacheDropCount}`,
    `- **Total Tokens**: ${record.totals.total.toLocaleString()} (Ref Cost: $${record.totals.costUsd.toFixed(4)})`,
    '',
    '---',
    ''
  ]

  let messageIndex = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
    } catch {
      continue
    }

    if (record.agent === 'dsh') {
      if (obj.type !== 'user/message' && obj.type !== 'assistant/message') continue
      const data = obj.data as { content?: unknown; message?: { content?: unknown } }
      const blocks = data?.message?.content ?? data?.content
      const text = typeof blocks === 'string' ? blocks : Array.isArray(blocks)
        ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n') : ''
      if (text) out.push(obj.type === 'user/message' ? '## User (' + (++messageIndex) + ')' : '### Assistant', '', text, '')
    } else if (record.agent === 'antigravity') {
      const stepType = String(obj.type || '')
      if (stepType === 'USER_INPUT' && typeof obj.content === 'string') {
        const cleaned = cleanUserTextForMarkdown(obj.content)
        if (!cleaned) continue
        messageIndex += 1
        out.push(`## User (${messageIndex})`, '', cleaned, '')
      } else if (stepType === 'PLANNER_RESPONSE') {
        const responseText =
          typeof obj.content === 'string'
            ? obj.content.trim()
            : typeof obj.response === 'string'
              ? obj.response.trim()
              : typeof obj.text === 'string'
                ? obj.text.trim()
                : ''
        if (!responseText) continue
        out.push('### Assistant', '', responseText, '')
      }
    } else {
      const topType = String(obj.type || '')
      const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : {}) as Record<string, unknown>
      if (topType === 'response_item' && payload.type === 'message') {
        const role = String(payload.role || '')
        if (role !== 'user' && role !== 'assistant') continue
        const items = Array.isArray(payload.content) ? payload.content : []
        const text = items
          .map((item) => {
            if (typeof item === 'string') return item
            if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
              return String((item as { text: string }).text)
            }
            return ''
          })
          .join('\n')
          .trim()
        if (!text) continue
        if (role === 'user') {
          if (text.startsWith('# AGENTS.md') || text.startsWith('<environment_context>')) continue
          messageIndex += 1
          out.push(`## User (${messageIndex})`, '', text, '')
        } else {
          out.push('### Assistant', '', text, '')
        }
      }
    }
  }

  return out.join('\n')
}

export function parseDsh(content: string, sourceFilePath: string, fallbackId: string, mtimeMs: number, threshold = 25): ParsedSessionRecord | null {
  const turns: TurnTelemetry[] = []
  let sessionId = fallbackId, title = '', model = 'DeepSeek'
  let cwd: string | null = null
  let createdAt = mtimeMs, start = 0
  let cap: number | null = null
  let state: AgentRunState = 'done'
  let auxiliary = false
  let firstAttempt: number | undefined
  let subagentName: string | undefined
  const children = new Set<string>()
  const composition = new DshComposition()
  let weights = composition.snapshot()
  let sequence = 0
  const boundaries = new Set<number>()
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    const event = JSON.parse(line)
    const d = event.data ?? {}
    const time = asNonNegInt(event.time)
    const seq = Number.isInteger(event.seq) ? event.seq : sequence
    sequence++
    if (event.type === 'assistant/message' && d.usage) weights = composition.snapshot()
    composition.consume(String(event.type), seq, d, event.surfaceOp)
    switch (event.type) {
      case 'session':
        sessionId = event.id || fallbackId
        cwd = event.cwd || null
        createdAt = asNonNegInt(event.createdAt) || mtimeMs
        auxiliary = event.delegationDepth > 0
        break
      case 'session/title': title = String(d.title || '').slice(0, 120); break
      case 'turn/start': state = 'working'; break
      case 'turn/end': state = 'done'; break
      case 'step/start': start = time; firstAttempt = undefined; break
      case 'assistant/attempt': firstAttempt ??= firstDshOutput(d.stream); break
      case 'session/end-seed':
        if (d.inherited === true) {
          turns.length = 0
          boundaries.clear()
          children.clear()
        }
        break
      case 'subagent/catalog':
      case 'team/member': {
        const id = event.type === 'subagent/catalog' ? d.childId :
          d.member?.phase === 'active' && d.member.id !== d.teamId ? d.member.id : null
        if (typeof id === 'string' && id && id !== sessionId) children.add('dsh:' + id)
        break
      }
      case 'subagent/descriptor':
        auxiliary = true
        if (typeof d.label === 'string') subagentName = d.label.slice(0, 80)
        break
      case 'compaction/prune':
      case 'compaction/summary':
        boundaries.add(turns.length)
        break
      case 'model/selection':
      case 'request/context':
        model = d.model || model
        cap = asNonNegInt(d.contextWindow) || cap
        break
      case 'assistant/message': {
        const u = d.usage
        if (!u) break
        const uncachedInput = asNonNegInt(u.inputTokens)
        const cacheRead = asNonNegInt(u.cacheReadTokens)
        const cacheWrite = asNonNegInt(u.cacheWriteTokens)
        const output = asNonNegInt(u.outputTokens)
        const contextUsed = uncachedInput + cacheRead + cacheWrite
        if (!contextUsed && !output) break
        const reasoning = Math.min(output, asNonNegInt(u.reasoningTokens))
        const first = firstAttempt ?? firstDshOutput(d.stream)
        firstAttempt = undefined
        const durationMs = first && time > first ? time - first : null
        const raw = String(d.message?.source?.model || model)
        turns.push({
          index: turns.length + 1, id: 'dsh-' + event.seq, timestampMs: time || mtimeMs,
          model: raw, shortModel: formatShortModelName(raw), uncachedInput, cacheRead, cacheWrite,
          output: output - reasoning, reasoning, totalTokens: contextUsed + output, contextUsed, contextWindow: cap,
          contextPercent: computeContextPercent(contextUsed, cap), kvHitPercent: computeKvHitPercent(cacheRead, contextUsed),
          durationMs, ttftMs: start && first !== undefined && first >= start ? first - start : null, tps: computeTps(output, durationMs),
          costUsd: null, cacheSavingsUsd: null, flags: { compacted: false, cacheDrop: false, modelChanged: false }
        })
        start = 0
      }
    }
  }
  const last = turns.at(-1)
  if (!last) return null
  const diagnostics = applyTurnDiagnostics(turns, boundaries, threshold)
  const pending = boundaries.has(turns.length)
  if (pending) diagnostics.compactionCount++
  const { categories } = buildContextCategories({ agent: 'dsh', contextUsed: last.contextUsed,
    contextWindow: last.contextWindow, sqliteContext: null, weights })
  return {
    agent: 'dsh', sessionId, sessionKey: 'dsh:' + sessionId, title: title || 'DeepSeek ' + sessionId.slice(0, 8),
    model: last.model, shortModel: last.shortModel, cwd, branch: null, sourceFilePath, sourceKindHint: 'external',
    state, isAuxiliary: auxiliary, childKeys: [...children], subagentName, postCompact: pending ? 'pending' : undefined, createdAt, updatedAt: last.timestampMs, contextUsed: pending ? 0 : last.contextUsed,
    contextWindow: last.contextWindow, contextPercent: pending ? null : last.contextPercent, contextSource: 'transcript-estimate',
    contextCategories: pending ? [] : categories, latestKvHitPercent: last.kvHitPercent, latestTps: last.tps, latestTtftMs: last.ttftMs,
    ...diagnostics, ...summarizeTurns(turns), turns
  }
}
