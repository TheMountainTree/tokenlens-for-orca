import { execFile } from 'node:child_process'
import { existsSync, statSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CodexExtractedRateLimits } from './parsers'
import type { PaceStatus, QuotaBucketItem, QuotasSnapshot, WeeklyPaceInfo } from './protocol'

const WEEK_MS = 7 * 24 * 3600 * 1000
const DEFAULT_QUOTA_TTL_MS = 180_000
const CLI_TIMEOUT_MS = 10_000

export type QuotaCliRunner = (
  args: readonly string[],
  signal?: AbortSignal
) => Promise<unknown>

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return round1(Math.max(0, Math.min(100, value)))
}

export function computeWeeklyPace(
  usedPercent: number,
  resetsAt: number | null,
  nowMs = Date.now()
): WeeklyPaceInfo | null {
  if (!resetsAt || !Number.isFinite(resetsAt)) return null
  const remainingMs = Math.max(0, Math.min(WEEK_MS, resetsAt - nowMs))
  const elapsedPercent = clampPct(((WEEK_MS - remainingMs) / WEEK_MS) * 100)
  const deltaPercent = round1(usedPercent - elapsedPercent)
  let status: PaceStatus = 'on-track'
  if (deltaPercent > 10) status = 'ahead'
  else if (deltaPercent < -10) status = 'under'
  return {
    elapsedPercent,
    deltaPercent,
    status
  }
}

export function resolveOrcaBinary(
  env = process.env,
  execPath = process.execPath,
  exists: (p: string) => boolean = existsSync
): string {
  if (env.ORCA_CLI_COMMAND?.trim()) return env.ORCA_CLI_COMMAND.trim()
  if (env.ORCA_BIN?.trim()) return env.ORCA_BIN.trim()
  if (process.platform === 'win32') {
    // Worker host may run via resources/runtime/bun-aot/orca-runtime.exe instead of Orca.exe.
    let dir = path.win32.dirname(execPath)
    for (let depth = 0; depth < 6; depth++) {
      for (const candidate of [
        path.win32.join(dir, 'resources', 'bin', 'orca.exe'),
        path.win32.join(dir, 'bin', 'orca.exe')
      ]) {
        if (exists(candidate)) return candidate
      }
      const parent = path.win32.dirname(dir)
      if (!parent || parent === dir) break
      dir = parent
    }
    return 'orca'
  }
  return 'orca'
}

function buildCliEnv(env = process.env): Record<string, string | undefined> {
  if (process.platform !== 'win32') return env
  const hasAppData = Object.entries(env).some(
    ([k, v]) => k.toUpperCase() === 'APPDATA' && Boolean(v?.trim())
  )
  if (env.ORCA_USER_DATA_PATH?.trim() || hasAppData) return env
  const home = os.homedir().trim() || env.USERPROFILE?.trim() || env.HOME?.trim()
  if (!home) return env
  return { ...env, APPDATA: path.win32.join(home, 'AppData', 'Roaming') }
}

export function defaultExecOrcaJson(args: readonly string[], signal?: AbortSignal): Promise<unknown> {
  const bin = resolveOrcaBinary()
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        signal,
        killSignal: 'SIGTERM',
        windowsHide: true,
        env: buildCliEnv()
      },
      (err, stdout) => {
        if (err) {
          reject(err)
          return
        }
        try {
          resolve(JSON.parse(stdout))
        } catch (parseErr) {
          reject(
            new Error(
              `Invalid JSON from Orca CLI: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
            )
          )
        }
      }
    )
  })
}

function asNullableNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

function asNullableString(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

function makeBucket(params: {
  id: string
  label: string
  group: string
  windowMinutes: number
  usedPercent: number
  resetsAt: number | null
  resetDescription: string | null
  nowMs: number
}): QuotaBucketItem {
  const used = clampPct(params.usedPercent)
  const isMonthly = params.id === 'codex-monthly'
  const isWeekly = !isMonthly && params.windowMinutes >= 10000
  return {
    id: params.id,
    label: params.label,
    group: params.group,
    windowLabel: isMonthly ? 'monthly' : isWeekly ? '7d' : '5h',
    usedPercent: used,
    remainingPercent: clampPct(100 - used),
    resetsAt: params.resetsAt,
    resetDescription: params.resetDescription,
    pace: isWeekly ? computeWeeklyPace(used, params.resetsAt, params.nowMs) : null
  }
}

export function parseAccountListQuotas(
  payload: unknown,
  codexFallback: CodexExtractedRateLimits | null,
  nowMs = Date.now()
): QuotasSnapshot {
  const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null
  const result = root?.ok && root.result && typeof root.result === 'object'
    ? (root.result as Record<string, unknown>)
    : null
  const rateLimits =
    result?.rateLimits && typeof result.rateLimits === 'object'
      ? (result.rateLimits as Record<string, unknown>)
      : null

  // Antigravity quota parsing
  const agAccountSection =
    result?.antigravity && typeof result.antigravity === 'object'
      ? (result.antigravity as Record<string, unknown>)
      : null
  const agAccountsArr = Array.isArray(agAccountSection?.accounts) ? agAccountSection.accounts : []
  const agCurrent =
    agAccountSection?.currentAccount && typeof agAccountSection.currentAccount === 'object'
      ? (agAccountSection.currentAccount as Record<string, unknown>)
      : null
  const agRl =
    rateLimits?.antigravity && typeof rateLimits.antigravity === 'object'
      ? (rateLimits.antigravity as Record<string, unknown>)
      : null

  const agMeta =
    agRl?.usageMetadata && typeof agRl.usageMetadata === 'object'
      ? (agRl.usageMetadata as Record<string, unknown>)
      : null
  const agMetaAcc =
    agMeta?.account && typeof agMeta.account === 'object'
      ? (agMeta.account as Record<string, unknown>)
      : null

  const agAccountLabel = asNullableString(agMetaAcc?.email) ?? asNullableString(agCurrent?.email)
  const agRawBuckets = Array.isArray(agRl?.buckets) ? agRl.buckets : []
  const agBuckets: QuotaBucketItem[] = []

  for (let i = 0; i < agRawBuckets.length; i++) {
    const b = agRawBuckets[i]
    if (!b || typeof b !== 'object') continue
    const rec = b as Record<string, unknown>
    const used = asNullableNumber(rec.usedPercent)
    if (used === null) continue
    const winMin = asNullableNumber(rec.windowMinutes) ?? 300
    agBuckets.push(
      makeBucket({
        id: asNullableString(rec.id) ?? `ag-${i}`,
        label: asNullableString(rec.name) ?? `Antigravity (${winMin >= 10000 ? '7d' : '5h'})`,
        group: asNullableString(rec.group) ?? 'Antigravity',
        windowMinutes: winMin,
        usedPercent: used,
        resetsAt: asNullableNumber(rec.resetsAt),
        resetDescription: asNullableString(rec.resetDescription),
        nowMs
      })
    )
  }

  if (agBuckets.length === 0 && agRl) {
    const session = agRl.session && typeof agRl.session === 'object' ? (agRl.session as Record<string, unknown>) : null
    const weekly = agRl.weekly && typeof agRl.weekly === 'object' ? (agRl.weekly as Record<string, unknown>) : null
    if (session && asNullableNumber(session.usedPercent) !== null) {
      agBuckets.push(
        makeBucket({
          id: 'ag-session',
          label: 'Antigravity · 5h',
          group: 'Antigravity',
          windowMinutes: asNullableNumber(session.windowMinutes) ?? 300,
          usedPercent: Number(session.usedPercent),
          resetsAt: asNullableNumber(session.resetsAt),
          resetDescription: asNullableString(session.resetDescription),
          nowMs
        })
      )
    }
    if (weekly && asNullableNumber(weekly.usedPercent) !== null) {
      agBuckets.push(
        makeBucket({
          id: 'ag-weekly',
          label: 'Antigravity · 7d',
          group: 'Antigravity',
          windowMinutes: asNullableNumber(weekly.windowMinutes) ?? 10080,
          usedPercent: Number(weekly.usedPercent),
          resetsAt: asNullableNumber(weekly.resetsAt),
          resetDescription: asNullableString(weekly.resetDescription),
          nowMs
        })
      )
    }
  }

  const agStatusRaw = asNullableString(agRl?.status)
  const agStatus: 'ok' | 'unavailable' | 'error' =
    agStatusRaw === 'ok' || agBuckets.length > 0
      ? 'ok'
      : agStatusRaw === 'error'
        ? 'error'
        : 'unavailable'

  // Codex quota parsing (official CLI primary, local rollout rate_limits fallback)
  const cdxAccountSection =
    result?.codex && typeof result.codex === 'object'
      ? (result.codex as Record<string, unknown>)
      : null
  const cdxSysDefault =
    cdxAccountSection?.systemDefault && typeof cdxAccountSection.systemDefault === 'object'
      ? (cdxAccountSection.systemDefault as Record<string, unknown>)
      : null
  const cdxRl =
    rateLimits?.codex && typeof rateLimits.codex === 'object'
      ? (rateLimits.codex as Record<string, unknown>)
      : null

  const accounts = Array.isArray(cdxAccountSection?.accounts) ? cdxAccountSection.accounts : []
  const activeId = asNullableString(cdxAccountSection?.activeAccountId)
  const active = activeId ? accounts.find(a => a?.id === activeId) : null
  const cdxAccountLabel = activeId ? asNullableString(active?.email) : asNullableString(cdxSysDefault?.email)
  const cdxBuckets: QuotaBucketItem[] = []
  let cdxPlanType = asNullableString(cdxRl?.planType)
  let cdxUpdatedAt = asNullableNumber(cdxRl?.updatedAt)
  let cdxError = asNullableString(cdxRl?.error)

  const cdxSession = cdxRl?.session && typeof cdxRl.session === 'object' ? (cdxRl.session as Record<string, unknown>) : null
  const cdxWeekly = cdxRl?.weekly && typeof cdxRl.weekly === 'object' ? (cdxRl.weekly as Record<string, unknown>) : null

  if (cdxSession && asNullableNumber(cdxSession.usedPercent) !== null) {
    cdxBuckets.push(
      makeBucket({
        id: 'codex-5h',
        label: 'Codex · 5h',
        group: 'Codex',
        windowMinutes: asNullableNumber(cdxSession.windowMinutes) ?? 300,
        usedPercent: Number(cdxSession.usedPercent),
        resetsAt: asNullableNumber(cdxSession.resetsAt),
        resetDescription: asNullableString(cdxSession.resetDescription),
        nowMs
      })
    )
  }
  if (cdxWeekly && asNullableNumber(cdxWeekly.usedPercent) !== null) {
    cdxBuckets.push(
      makeBucket({
        id: 'codex-weekly',
        label: 'Codex · 7d',
        group: 'Codex',
        windowMinutes: asNullableNumber(cdxWeekly.windowMinutes) ?? 10080,
        usedPercent: Number(cdxWeekly.usedPercent),
        resetsAt: asNullableNumber(cdxWeekly.resetsAt),
        resetDescription: asNullableString(cdxWeekly.resetDescription),
        nowMs
      })
    )
  }

  const monthly = cdxRl?.monthly as Record<string, unknown> | undefined
  const monthlyUsed = asNullableNumber(monthly?.usedPercent)
  if (monthlyUsed !== null) {
    cdxBuckets.push(makeBucket({
      id: 'codex-monthly',
      label: 'Codex · Monthly',
      group: 'Codex',
      windowMinutes: asNullableNumber(monthly?.windowMinutes) ?? 43200,
      usedPercent: monthlyUsed,
      resetsAt: asNullableNumber(monthly?.resetsAt),
      resetDescription: asNullableString(monthly?.resetDescription),
      nowMs
    }))
  }

  // Fallback to Codex rollout rate_limits if official CLI produced no Codex quota buckets
  if (cdxBuckets.length === 0 && codexFallback) {
    if (codexFallback.session) {
      cdxBuckets.push(
        makeBucket({
          id: 'codex-5h',
          label: 'Codex · 5h (Rollout)',
          group: 'Codex',
          windowMinutes: codexFallback.session.windowMinutes,
          usedPercent: codexFallback.session.usedPercent,
          resetsAt: codexFallback.session.resetsAt,
          resetDescription: null,
          nowMs
        })
      )
    }
    if (codexFallback.weekly) {
      cdxBuckets.push(
        makeBucket({
          id: 'codex-weekly',
          label: 'Codex · 7d (Rollout)',
          group: 'Codex',
          windowMinutes: codexFallback.weekly.windowMinutes,
          usedPercent: codexFallback.weekly.usedPercent,
          resetsAt: codexFallback.weekly.resetsAt,
          resetDescription: null,
          nowMs
        })
      )
    }
    if (!cdxPlanType) cdxPlanType = codexFallback.planType
    if (!cdxUpdatedAt) cdxUpdatedAt = codexFallback.updatedAt
    if (cdxBuckets.length > 0) cdxError = null
  }

  const cdxCreditsObj =
    cdxRl?.rateLimitResetCredits && typeof cdxRl.rateLimitResetCredits === 'object'
      ? (cdxRl.rateLimitResetCredits as Record<string, unknown>)
      : null
  const cdxStatusRaw = asNullableString(cdxRl?.status)
  const cdxStatus: 'ok' | 'unavailable' | 'error' =
    cdxBuckets.length > 0 || cdxStatusRaw === 'ok'
      ? 'ok'
      : cdxStatusRaw === 'error'
        ? 'error'
        : 'unavailable'

  return {
    antigravity: {
      status: agStatus,
      accountLabel: agAccountLabel,
      accountCount: agAccountsArr.length,
      updatedAt: asNullableNumber(agRl?.updatedAt),
      error: asNullableString(agRl?.error),
      buckets: agBuckets
    },
    codex: {
      status: cdxStatus,
      accountLabel: cdxAccountLabel,
      planType: cdxPlanType,
      resetCredits: asNullableNumber(cdxCreditsObj?.availableCount),
      nextCreditExpiry: asNullableNumber(cdxCreditsObj?.nextExpiresAt),
      updatedAt: cdxUpdatedAt,
      error: cdxError,
      buckets: cdxBuckets
    }
  }
}

// Only project dated aggregates. Never forward plugin config, sessions or account details.
export function parseMeter(raw: string): QuotasSnapshot['dshMeter'] {
  const ledger = JSON.parse(raw)
  const ref = ledger.balanceRef
  const date = Object.keys(ledger.days ?? {}).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort().at(-1)
  const row = date && ledger.days[date]
  const reference = Number.isFinite(ref?.total) && /^[A-Z]{3}$/.test(ref.currency) &&
    Number.isFinite(ref.at) && ref.at > 0 && ref.at < 8640000000000000
    ? { total: ref.total, currency: ref.currency, at: ref.at } : null
  const day = date && Number.isFinite(row?.cost) && Number.isSafeInteger(row.calls)
    ? { date, calls: row.calls, usd: row.cost, cny: Number.isFinite(row.costCny) ? row.costCny : null } : null
  return reference || day ? { reference, day } : undefined
}

export class QuotaFetcher {
  private meterStamp = ''
  private meter: QuotasSnapshot['dshMeter']
  private readMeter() {
    try {
      const file = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'storages', 'cost-meter', 'ledger.json')
      const stat = statSync(file)
      if (stat.size > 32 * 1024 * 1024) return undefined
      const stamp = stat.mtimeMs + ':' + stat.size
      if (stamp !== this.meterStamp) {
        this.meter = parseMeter(readFileSync(file, 'utf8'))
        this.meterStamp = stamp
      }
      return this.meter
    } catch { return undefined }
  }

  private readonly runner: QuotaCliRunner
  private readonly ttlMs: number
  private lastPayload: unknown = null
  private lastFetchedAt = -Infinity
  private lastError: string | null = null
  private inFlight: Promise<unknown> | null = null

  constructor(options?: { runner?: QuotaCliRunner; ttlMs?: number }) {
    this.runner = options?.runner ?? defaultExecOrcaJson
    this.ttlMs = options?.ttlMs ?? DEFAULT_QUOTA_TTL_MS
  }

  async getQuotas(
    codexFallback: CodexExtractedRateLimits | null,
    options?: { force?: boolean; nowMs?: number; signal?: AbortSignal; onRefresh?: () => void }
  ): Promise<QuotasSnapshot> {
    const nowMs = options?.nowMs ?? Date.now()
    const ttl = this.lastError ? Math.min(this.ttlMs, 30_000) : this.ttlMs
    const stale = nowMs < this.lastFetchedAt || nowMs - this.lastFetchedAt >= ttl
    if (options?.force || stale) {
      if (!options?.force && options?.onRefresh) {
        if (!this.inFlight) void this.refreshPayload(nowMs, options.signal).then(options.onRefresh)
      } else {
        await this.refreshPayload(nowMs, options?.signal)
      }
    }

    return this.peek(codexFallback, nowMs)
  }

  peek(codexFallback: CodexExtractedRateLimits | null, nowMs = Date.now()): QuotasSnapshot {
    const parsed = parseAccountListQuotas(this.lastPayload, codexFallback, nowMs)
    if (this.lastError && parsed.antigravity.status === 'unavailable' && !parsed.antigravity.error) {
      parsed.antigravity.error = this.lastError
    }
    parsed.dshMeter = this.readMeter()
    return parsed
  }

  private async refreshPayload(nowMs: number, signal?: AbortSignal): Promise<void> {
    if (this.inFlight) {
      await this.inFlight
      return
    }
    this.inFlight = (async () => {
      try {
        const res = await this.runner(['account', 'list', '--json'], signal)
        if (!res || typeof res !== 'object' || !('ok' in res) || !res.ok || !('result' in res) || !res.result) {
          throw new Error('Invalid Orca account response')
        }
        this.lastPayload = res
        this.lastFetchedAt = nowMs
        this.lastError = null
      } catch (err) {
        this.lastFetchedAt = nowMs
        this.lastError = err instanceof Error ? err.message : String(err)
      } finally {
        this.inFlight = null
      }
    })()
    await this.inFlight
  }
}
