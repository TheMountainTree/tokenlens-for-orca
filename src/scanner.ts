import { readDsh } from './dsh'
import { parseDsh } from './parsers'
import { readCodexFile, type CodexCursor } from './codex-reader'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readAgySqliteReadOnly } from './agy-sqlite'
import {
  type CodexExtractedRateLimits,
  type ParsedSessionRecord,
  parseAgySteps,
  mergeAgySteps
} from './parsers'

export interface ScannerTarget {
  agent: 'antigravity' | 'codex' | 'dsh'
  sessionId: string
  identity?: string
  transcriptPath: string
  dbPath: string | null
  mtimeMs: number
  size: number
}

interface CacheItem {
  cursor?: CodexCursor
  agySteps?: ReturnType<typeof parseAgySteps>
  identity?: string
  mtimeMs: number
  size: number
  dbStamp: string
  dbReadAt: number
  sqliteData: ReturnType<typeof readAgySqliteReadOnly>
  kvDropThresholdPercent: number
  record: ParsedSessionRecord | null
  rateLimits: CodexExtractedRateLimits | null
}

interface ScanOptions {
  kvDropThresholdPercent?: number
  nowMs?: number
  force?: boolean
  priority?: ReadonlyMap<string, number>
}

interface ScanResult {
  records: ParsedSessionRecord[]
  latestCodexRateLimits: CodexExtractedRateLimits | null
  errorCount: number
  loadingHistory: boolean
}

// Budget by source size. Prefer recent sessions when the history exceeds this limit.
const AGY_CACHE_BYTES = 8 * 1024 * 1024
const MAX_SCAN_AGE_MS = 35 * 24 * 3600 * 1000
const MAX_TRACKED_FILES = 220

function safeReaddir(dirPath: string) {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return []
  }
}

function safeStat(filePath: string): { mtimeMs: number; size: number; identity: string; isFile: boolean } | null {
  try {
    const st = statSync(filePath)
    return { mtimeMs: st.mtimeMs, size: st.size, identity: st.dev + ':' + st.ino, isFile: st.isFile() }
  } catch {
    return null
  }
}

function dbFileStamp(dbPath: string | null): string {
  if (!dbPath) return ''
  const main = safeStat(dbPath)
  if (!main || !main.isFile) return ''
  const wal = safeStat(`${dbPath}-wal`)
  const walPart = wal && wal.isFile && wal.size > 0 ? `${wal.mtimeMs}:${wal.size}` : ''
  return `${main.mtimeMs}:${main.size}|${walPart}`
}

export function resolveOrcaDataDirs(homeDir = os.homedir(), env = process.env): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | undefined) => {
    const clean = raw?.trim()
    if (!clean) return
    const key = process.platform === 'win32' ? clean.toLowerCase() : clean
    if (seen.has(key)) return
    seen.add(key)
    dirs.push(clean)
  }

  push(env.ORCA_USER_DATA_PATH)
  if (process.platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming')
    push(path.join(appData, 'orca'))
  } else if (process.platform === 'darwin') {
    push(path.join(homeDir, 'Library', 'Application Support', 'orca'))
  } else {
    const xdg = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config')
    push(path.join(xdg, 'orca'))
  }
  return dirs
}

function collectAgyBrainDirs(homeDir: string, orcaDirs: readonly string[]): string[] {
  const rawDirs: string[] = [
    path.join(homeDir, '.gemini', 'antigravity', 'brain'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')
  ]

  const pushSessionSlots = (sessionsParentDir: string) => {
    for (const ent of safeReaddir(sessionsParentDir)) {
      if (ent.isDirectory()) {
        rawDirs.push(path.join(sessionsParentDir, ent.name, 'brain'))
      }
    }
  }

  pushSessionSlots(path.join(homeDir, '.gemini', 'antigravity-cli', 'sessions'))

  for (const orcaDir of orcaDirs) {
    pushSessionSlots(path.join(orcaDir, 'agy-sessions'))
    rawDirs.push(path.join(orcaDir, 'antigravity-chat', 'antigravity-acp', 'brain'))
    rawDirs.push(path.join(orcaDir, 'antigravity-chat', 'antigravity-cli', 'brain'))
    pushSessionSlots(path.join(orcaDir, 'antigravity-chat', 'antigravity-cli', 'sessions'))

    const agAccountsDir = path.join(orcaDir, 'antigravity-accounts')
    for (const acc of safeReaddir(agAccountsDir)) {
      if (!acc.isDirectory()) continue
      rawDirs.push(path.join(agAccountsDir, acc.name, 'antigravity-acp', 'brain'))
      rawDirs.push(path.join(agAccountsDir, acc.name, 'antigravity-cli', 'brain'))
      pushSessionSlots(path.join(agAccountsDir, acc.name, 'antigravity-cli', 'sessions'))
    }
  }

  const unique: string[] = []
  const seen = new Set<string>()
  for (const dir of rawDirs) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key) || !existsSync(dir)) continue
    seen.add(key)
    unique.push(dir)
  }
  return unique
}

function collectCodexSessionDirs(homeDir: string, orcaDirs: readonly string[], env = process.env): string[] {
  const rawDirs: string[] = []
  if (env.CODEX_HOME?.trim()) {
    rawDirs.push(path.join(env.CODEX_HOME.trim(), 'sessions'))
  }
  rawDirs.push(path.join(homeDir, '.codex', 'sessions'))

  for (const orcaDir of orcaDirs) {
    rawDirs.push(path.join(orcaDir, 'codex-runtime-home', 'sessions'))
    const codexAccDir = path.join(orcaDir, 'codex-accounts')
    for (const acc of safeReaddir(codexAccDir)) {
      if (acc.isDirectory()) {
        rawDirs.push(path.join(codexAccDir, acc.name, 'sessions'))
      }
    }
  }

  const unique: string[] = []
  const seen = new Set<string>()
  for (const dir of rawDirs) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key) || !existsSync(dir)) continue
    seen.add(key)
    unique.push(dir)
  }
  return unique
}

function walkCodexJsonlFiles(rootDir: string, out: ScannerTarget[], depth = 0): void {
  if (depth > 4) return
  for (const ent of safeReaddir(rootDir)) {
    const full = path.join(rootDir, ent.name)
    if (ent.isDirectory()) {
      walkCodexJsonlFiles(full, out, depth + 1)
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      const st = safeStat(full)
      if (!st || !st.isFile || st.size <= 0) continue
      const base = path.basename(ent.name, '.jsonl')
      const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
      out.push({
        agent: 'codex',
        sessionId: uuidMatch?.[1] ?? base,
        identity: st.identity,
        transcriptPath: full,
        dbPath: null,
        mtimeMs: st.mtimeMs,
        size: st.size
      })
    }
  }
}

export class LocalTranscriptScanner {
  private readonly cache = new Map<string, CacheItem>()
  private readonly homeDir: string
  private readonly env: Record<string, string | undefined>

  constructor(options?: { homeDir?: string; env?: Record<string, string | undefined> }) {
    this.homeDir = options?.homeDir?.trim() || os.homedir()
    this.env = options?.env ?? process.env
  }

  discoverTargets(nowMs = Date.now(), priority?: ReadonlyMap<string, number>): ScannerTarget[] {
    const orcaDirs = resolveOrcaDataDirs(this.homeDir, this.env)
    const targets: ScannerTarget[] = []
    const seenFiles = new Set<string>()

    const pushTarget = (target: ScannerTarget) => {
      const key = process.platform === 'win32' ? target.transcriptPath.toLowerCase() : target.transcriptPath
      if (seenFiles.has(key)) return
      if (nowMs - target.mtimeMs > MAX_SCAN_AGE_MS) return
      seenFiles.add(key)
      targets.push(target)
    }

    for (const brainDir of collectAgyBrainDirs(this.homeDir, orcaDirs)) {
      const slotRoot = path.dirname(brainDir)
      for (const conv of safeReaddir(brainDir)) {
        if (!conv.isDirectory()) continue
        const transcriptPath = path.join(brainDir, conv.name, '.system_generated', 'logs', 'transcript.jsonl')
        const st = safeStat(transcriptPath)
        if (!st || !st.isFile || st.size <= 0) continue
        const candidateDb = path.join(slotRoot, 'conversations', `${conv.name}.db`)
        pushTarget({
          agent: 'antigravity',
          sessionId: conv.name,
          transcriptPath,
          identity: st.identity,
          dbPath: existsSync(candidateDb) ? candidateDb : null,
          mtimeMs: st.mtimeMs,
          size: st.size
        })
      }
    }

    const root = path.join(this.env.DSH_HOME || path.join(this.homeDir, '.dsh'), 'sessions')
    for (const project of safeReaddir(root)) {
      if (!project.isDirectory()) continue
      const dir = path.join(root, project.name)
      for (const session of safeReaddir(dir)) {
        if (!session.isDirectory()) continue
        for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
          const transcriptPath = path.join(dir, session.name, name)
          const st = safeStat(transcriptPath)
          if (!st?.size) continue
          pushTarget({ agent: 'dsh', sessionId: session.name, transcriptPath, identity: st.identity,
            dbPath: null, mtimeMs: st.mtimeMs, size: st.size })
          break
        }
      }
    }

    const codexTargets: ScannerTarget[] = []
    for (const dir of collectCodexSessionDirs(this.homeDir, orcaDirs, this.env)) {
      walkCodexJsonlFiles(dir, codexTargets)
    }
    for (const target of codexTargets) {
      pushTarget(target)
    }

    targets.sort((a, b) =>
      (priority?.get(b.sessionId) ?? 0) - (priority?.get(a.sessionId) ?? 0) || b.mtimeMs - a.mtimeMs
    )
    return targets.slice(0, MAX_TRACKED_FILES)
  }

  scan(options?: ScanOptions): ScanResult {
    return this.scanBatches(options, false).next().value
  }

  async scanAsync(options?: ScanOptions, isCancelled?: () => boolean): Promise<ScanResult> {
    const gen = this.scanBatches(options, true)
    let step = gen.next()
    while (!step.done) {
      if (isCancelled?.()) return step.value
      await new Promise<void>(resolve => {
        const handle = setTimeout(resolve, 0)
        if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
          ;(handle as { unref?: () => void }).unref?.()
        }
      })
      if (isCancelled?.()) return step.value
      step = gen.next()
    }
    return step.value
  }

  *scanBatches(options?: ScanOptions, staged = true): Generator<ScanResult, ScanResult, void> {
    const nowMs = options?.nowMs ?? Date.now()
    const kvDropThresholdPercent = options?.kvDropThresholdPercent ?? 25
    const targets = this.discoverTargets(nowMs, options?.priority)
    const activeKeys = new Set<string>()
    const records: ParsedSessionRecord[] = []
    let latestCodexRateLimits: CodexExtractedRateLimits | null = null
    let errorCount = 0

    let budget = AGY_CACHE_BYTES
    let deadline = 0
    for (const [index, target] of targets.entries()) {
      // Publish a small first batch, then yield between files to service panel requests.
      if (staged && index >= 2 && (index === 2 || Date.now() >= deadline)) {
        yield { records: records.slice(), latestCodexRateLimits, errorCount, loadingHistory: true }
        deadline = Date.now() + 12
      }
      const keepSteps = target.agent === 'antigravity' && target.size <= budget
      if (keepSteps) budget -= target.size
      const cacheKey = process.platform === 'win32' ? target.transcriptPath.toLowerCase() : target.transcriptPath
      activeKeys.add(cacheKey)
      const cached = this.cache.get(cacheKey)
      if (cached && !keepSteps) cached.agySteps = undefined
      const unchanged = cached && cached.mtimeMs === target.mtimeMs &&
        cached.size === target.size && cached.identity === target.identity
      // Keep the stamp paired with the data actually read, even if the transcript advances.
      const deferDb = target.dbPath && !(cached?.record?.postCompact && !unchanged) && cached?.dbStamp.split('|')[1] &&
        !options?.force && nowMs >= cached.dbReadAt && nowMs - cached.dbReadAt < 15_000
      const dbStamp = deferDb && cached ? cached.dbStamp : dbFileStamp(target.dbPath)
      if (
        cached && unchanged &&
        cached.dbStamp === dbStamp &&
        !(target.dbPath && !cached.sqliteData && (options?.force || nowMs - cached.dbReadAt >= 120_000)) &&
        cached.kvDropThresholdPercent === kvDropThresholdPercent
      ) {
        if (cached.record) records.push(cached.record)
        if (
          cached.rateLimits &&
          (!latestCodexRateLimits || cached.rateLimits.updatedAt > latestCodexRateLimits.updatedAt)
        ) {
          latestCodexRateLimits = cached.rateLimits
        }
        continue
      }

      try {
        let agySteps: CacheItem['agySteps']
        let cursor: CodexCursor | undefined
        let record: ParsedSessionRecord | null = null
        let rateLimits: CodexExtractedRateLimits | null = null

        let sqliteData: CacheItem['sqliteData'] = null
        if (target.agent === 'dsh') {
          record = parseDsh(readDsh(target.transcriptPath), target.transcriptPath, target.sessionId, target.mtimeMs, kvDropThresholdPercent)
        } else if (target.agent === 'antigravity') {
          agySteps = (unchanged && cached ? cached.agySteps : undefined) ??
            parseAgySteps(readFileSync(target.transcriptPath, 'utf8'))
          sqliteData = deferDb && cached ? cached.sqliteData : target.dbPath ? readAgySqliteReadOnly(target.dbPath) : null
          record = mergeAgySteps(agySteps, {
            sessionId: target.sessionId,
            mtimeMs: target.mtimeMs,
            sourceFilePath: target.transcriptPath,
            sqliteData,
            kvDropThresholdPercent
          })
        } else {
          const resume = cached && target.size > cached.size &&
            target.mtimeMs >= cached.mtimeMs && cached.kvDropThresholdPercent === kvDropThresholdPercent
          const parsed = readCodexFile({
            fallbackSessionId: target.sessionId,
            mtimeMs: target.mtimeMs,
            sourceFilePath: target.transcriptPath,
            kvDropThresholdPercent
          }, resume ? cached.cursor : undefined)
          cursor = parsed.cursor
          record = parsed.record
          rateLimits = parsed.rateLimits
        }

        this.cache.set(cacheKey, {
          cursor,
          identity: target.identity,
          agySteps: keepSteps ? agySteps : undefined,
          mtimeMs: target.mtimeMs,
          size: target.size,
          dbStamp,
          dbReadAt: deferDb && cached ? cached.dbReadAt : nowMs,
          sqliteData,
          kvDropThresholdPercent,
          record,
          rateLimits
        })

        if (record) records.push(record)
        if (
          rateLimits &&
          (!latestCodexRateLimits || rateLimits.updatedAt > latestCodexRateLimits.updatedAt)
        ) {
          latestCodexRateLimits = rateLimits
        }
      } catch (err) {
        const transient = Boolean((err as { transient?: unknown } | null)?.transient)
        // Preserve a valid cursor on pre-append concurrent-write races; otherwise drop
        // the parser so a failed append can never poison subsequent incremental reads.
        if (!transient || !cached) {
          this.cache.delete(cacheKey)
          errorCount += 1
        }
        if (cached?.record) records.push(cached.record)
        if (cached?.rateLimits && (!latestCodexRateLimits || cached.rateLimits.updatedAt > latestCodexRateLimits.updatedAt)) {
          latestCodexRateLimits = cached.rateLimits
        }
      }
    }

    for (const key of this.cache.keys()) {
      if (!activeKeys.has(key)) {
        this.cache.delete(key)
      }
    }

    return { records, latestCodexRateLimits, errorCount, loadingHistory: false }
  }
}
