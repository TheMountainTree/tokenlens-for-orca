import { createRequire } from 'node:module'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fields, firstBytes, firstNumber, milliseconds, nested, readString } from './protobuf'

type SqliteStatement = {
  all(...params: unknown[]): Record<string, unknown>[]
  get(...params: unknown[]): Record<string, unknown> | undefined
}

type SqliteDatabase = {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}

type DatabaseSyncConstructor = new (
  path: string,
  options?: { readOnly?: boolean }
) => SqliteDatabase

let cachedDbCtor: DatabaseSyncConstructor | null | undefined

export function loadDatabaseSync(): DatabaseSyncConstructor | null {
  if (cachedDbCtor !== undefined) return cachedDbCtor
  try {
    const builtin = process.getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync?: DatabaseSyncConstructor }
      | undefined
    if (builtin && typeof builtin.DatabaseSync === 'function') {
      cachedDbCtor = builtin.DatabaseSync
      return cachedDbCtor
    }
  } catch {
    // Ignore and try createRequire fallback.
  }
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
      const req = createRequire(import.meta.url)
      const mod = req('node:sqlite') as { DatabaseSync?: DatabaseSyncConstructor }
      if (mod && typeof mod.DatabaseSync === 'function') {
        cachedDbCtor = mod.DatabaseSync
        return cachedDbCtor
      }
    }
  } catch {
    // node:sqlite unavailable in this runtime.
  }
  cachedDbCtor = null
  return null
}

const KNOWN_MODEL_ENUMS = new Map<number, string>([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash (High)'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini 4 Argon (High)'],
  [1418, 'Gemini 4 Argon (Medium)'],
  [1419, 'Gemini 4 Argon (Low)'],
  [1427, 'Gemini 4 Carbon (High)'],
  [1437, 'Gemini 4 Carbon (Medium)'],
  [1525, 'Gemini 4 Hydrogen (High)'],
  [1526, 'Gemini 4 Hydrogen (Medium)'],
  [1527, 'Gemini 4 Hydrogen (Low)'],
  [1528, 'Gemini 4 Hydrogen (XHigh)'],
  [1530, 'Gemini 4 Hydrogen (High)'],
  [1531, 'Gemini 4 Hydrogen (XHigh)'],
  [1532, 'Gemini 4 Neon (High)'],
  [1533, 'Gemini 4 Neon (Medium)'],
  [1535, 'Gemini 4 Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1667, 'Orchestrator (Carbon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini 4 Hydrogen (Orchestrator)']
])

export interface AgySqliteCategoryChild {
  label: string
  tokens: number
}

export interface AgySqliteCategoryGroup {
  key: string
  label: string
  tokens: number
  children: AgySqliteCategoryChild[]
}

export interface AgySqliteContext {
  usedTokens: number
  maxTokens: number
  categories: AgySqliteCategoryGroup[]
}

export interface AgySqliteGeneration {
  index: number
  stepIndices: number[]
  modelName: string
  responseModel: string
  modelEnum: number | null
  providerInputTokens: number | null
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  thinkingTokens: number
  ttftMs: number | null
  streamingMs: number | null
  context: AgySqliteContext | null
}

export interface AgySqliteStepTiming {
  createdMs: number | null
  finishedMs: number | null
  completedMs: number | null
  startedMs: number | null
}

export interface AgySqliteSnapshot {
  generations: AgySqliteGeneration[]
  stepTimings: Map<number, AgySqliteStepTiming>
  compactionSteps: number[]
  workspacePath: string | null
  recordedBranch: string | null
}

const DB_CACHE = new Map<string, { stamp: string; value: AgySqliteSnapshot }>()
const DB_CACHE_LIMIT = 64
const MAX_STAGE_BYTES = 48 * 1024 * 1024
const STAGE_CHUNK_BYTES = 64 * 1024
const MAX_STAGE_ATTEMPTS = 3
const ROLLBACK_HEADER_BYTES = 28

function decodeStepIndices(rawList: Array<number | Uint8Array>): number[] {
  const out: number[] = []
  for (const item of rawList) {
    if (typeof item === 'number') {
      out.push(item)
      continue
    }
    let val = 0
    let shift = 0
    for (let i = 0; i < item.length; i++) {
      const b = item[i]
      val |= (b & 127) << shift
      if ((b & 128) !== 0) {
        shift += 7
      } else {
        out.push(val)
        val = 0
        shift = 0
      }
    }
  }
  return out
}

function decodeGeneration(index: number, bytes: Uint8Array): AgySqliteGeneration {
  const gen = fields(bytes)
  const chat = nested(gen, 1)
  const usage = nested(chat, 4)
  const start = nested(chat, 9)
  const ctx = nested(start, 10)
  const breakdown = nested(ctx, 3)
  const modelEnum = firstNumber(chat, 3, 0) || null
  const modelName = readString(chat, 21) || readString(chat, 19) || (modelEnum ? KNOWN_MODEL_ENUMS.get(modelEnum) ?? '' : '')
  const responseModel = readString(chat, 19)
  const hasUsage = usage.has(2) || usage.has(5)
  const inputTokens = firstNumber(usage, 2, 0)
  const cacheReadTokens = firstNumber(usage, 5, 0)
  const maxTokens = firstNumber(ctx, 4, 0)

  let context: AgySqliteContext | null = null
  if (maxTokens > 0) {
    const rawGroups = (breakdown.get(1) ?? []).map((entry, groupIdx) => {
      if (!(entry instanceof Uint8Array)) {
        return { key: `group-${groupIdx}`, label: '', tokens: 0, children: [] }
      }
      const groupMap = fields(entry)
      const children: AgySqliteCategoryChild[] = (groupMap.get(5) ?? [])
        .map((childEntry) => {
          if (!(childEntry instanceof Uint8Array)) return { label: '', tokens: 0 }
          const childMap = fields(childEntry)
          return {
            label: readString(childMap, 1),
            tokens: firstNumber(childMap, 3, 0)
          }
        })
        .filter((c) => c.label && c.tokens > 0)
      return {
        key: `group-${groupIdx}`,
        label: readString(groupMap, 1),
        tokens: firstNumber(groupMap, 4, 0),
        children
      }
    })
    context = {
      usedTokens: firstNumber(ctx, 1, 0),
      maxTokens,
      categories: rawGroups
    }
  }

  return {
    index,
    stepIndices: decodeStepIndices(gen.get(2) ?? []),
    modelName,
    responseModel,
    modelEnum,
    providerInputTokens: hasUsage ? inputTokens + cacheReadTokens : null,
    inputTokens,
    cacheReadTokens,
    outputTokens: firstNumber(usage, 3, 0),
    thinkingTokens: firstNumber(usage, 9, 0),
    ttftMs: milliseconds(firstBytes(chat, 11)),
    streamingMs: milliseconds(firstBytes(chat, 12)),
    context
  }
}

function classifyCheckpoint(
  stepPayload: Uint8Array | null,
  status: number | null,
  hasStatus: boolean,
  hasPayload: boolean
): boolean {
  if (!hasPayload) {
    return !hasStatus || status === 3 || status === 5
  }
  if (stepPayload && stepPayload.length > 0) {
    try {
      const payload = fields(stepPayload)
      const cp = nested(payload, 30)
      if (cp.size > 0) {
        return Boolean(readString(cp, 5))
      }
      return hasStatus && status === 5
    } catch {
      return false
    }
  }
  return hasStatus && status === 5
}

function parseWorkspaceUri(rawUri: string): string | null {
  const raw = rawUri.trim()
  if (!raw) return null
  let p = raw
  if (/^file:\/\//i.test(p)) {
    p = p.replace(/^file:\/\//i, '')
    if (/^localhost\//i.test(p)) p = p.slice('localhost'.length)
  } else if (/^vscode-remote:\/\//i.test(p)) {
    p = p.replace(/^vscode-remote:\/\/[^/]*/i, '')
  }
  try {
    p = decodeURIComponent(p)
  } catch {
    // Keep raw path on malformed percent encoding.
  }
  p = p.replace(/\\/g, '/')
  if (/^\/[a-zA-Z]:(?:\/|$)/.test(p)) p = p.slice(1)
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p || null
}

function decodeWorkspaceInfo(bytes: Uint8Array): { path: string | null; branch: string | null } {
  try {
    const root = fields(bytes)
    for (const buf of root.get(1) ?? []) {
      if (!(buf instanceof Uint8Array) || buf.length === 0) continue
      try {
        const w = fields(buf)
        const parsed = parseWorkspaceUri(readString(w, 1) || readString(w, 2))
        const branch = readString(w, 4) || null
        if (parsed) return { path: parsed, branch }
      } catch {
        // Ignore malformed entry.
      }
    }
    for (const buf of root.get(7) ?? []) {
      if (!(buf instanceof Uint8Array) || buf.length === 0) continue
      const raw = Buffer.from(buf).toString('utf8').trim()
      if (!/^(?:file:\/\/|vscode-remote:\/\/|[a-zA-Z]:[\\/]|\/)/i.test(raw)) continue
      const parsed = parseWorkspaceUri(raw)
      if (parsed) return { path: parsed, branch: null }
    }
  } catch {
    // Ignore malformed metadata blob.
  }
  return { path: null, branch: null }
}

function sourceFileState(filePath: string): { sig: string; mtimeMs: number; size: number } | 'missing' | null {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return null
    return {
      sig: `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
      mtimeMs: st.mtimeMs,
      size: st.size
    }
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : null
  }
}

function rollbackJournalActive(journalPath: string): { active: boolean; sig: string | null } {
  let st
  try {
    st = lstatSync(journalPath, { throwIfNoEntry: true })
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { active: false, sig: 'missing' }
      : { active: true, sig: null }
  }
  if (!st || !st.isFile()) return { active: true, sig: null }
  const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  if (st.size === 0) return { active: false, sig }
  if (st.size < ROLLBACK_HEADER_BYTES) return { active: true, sig }
  const buf = Buffer.alloc(ROLLBACK_HEADER_BYTES)
  let fd: number | undefined
  try {
    fd = openSync(journalPath, 'r')
    if (readSync(fd, buf, 0, ROLLBACK_HEADER_BYTES, 0) < ROLLBACK_HEADER_BYTES) {
      return { active: true, sig }
    }
  } catch {
    return { active: true, sig: null }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close failure.
      }
    }
  }
  return { active: buf.some((b) => b !== 0), sig }
}

function copyFileBounded(src: string, dest: string, maxBytes: number): number {
  let inFd: number | undefined
  let outFd: number | undefined
  let copied = 0
  const buf = Buffer.allocUnsafe(Math.min(STAGE_CHUNK_BYTES, Math.max(1024, Math.floor(maxBytes) + 1)))
  try {
    inFd = openSync(src, 'r')
    outFd = openSync(dest, 'w', 0o600)
    while (true) {
      const toRead = Math.min(buf.length, Math.max(1, maxBytes - copied + 1))
      const n = readSync(inFd, buf, 0, toRead, null)
      if (n <= 0) break
      copied += n
      if (copied > maxBytes) {
        throw new Error('Stage snapshot byte budget exceeded')
      }
      let offset = 0
      while (offset < n) {
        offset += writeSync(outFd, buf, offset, n - offset)
      }
    }
    return copied
  } finally {
    if (inFd !== undefined) {
      try {
        closeSync(inFd)
      } catch {
        // Ignore.
      }
    }
    if (outFd !== undefined) {
      try {
        closeSync(outFd)
      } catch {
        // Ignore.
      }
    }
  }
}

function openReadOnlyDatabase(
  DatabaseSync: DatabaseSyncConstructor,
  dbPath: string
): {
  db: SqliteDatabase
  cleanup: (() => void) | null
  verifyConsistent: (() => boolean) | null
  stamp: string
} {
  const walPath = `${dbPath}-wal`
  const journalPath = `${dbPath}-journal`
  const journalInitial = rollbackJournalActive(journalPath)
  if (journalInitial.active) {
    throw new Error('Active SQLite rollback journal')
  }

  const dbBeforeInit = sourceFileState(dbPath)
  const walBeforeInit = sourceFileState(walPath)
  if (!dbBeforeInit || dbBeforeInit === 'missing') {
    throw new Error('Missing SQLite database')
  }
  if (walBeforeInit === 'missing' || (walBeforeInit && walBeforeInit.size === 0)) {
    const journalCheck = rollbackJournalActive(journalPath)
    if (journalCheck.active || journalCheck.sig !== journalInitial.sig) {
      throw new Error('Unstable rollback journal before immutable open')
    }
    const stamp = `${dbBeforeInit.mtimeMs}:${dbBeforeInit.size}|`
    const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`
    return {
      db: new DatabaseSync(uri, { readOnly: true }),
      cleanup: null,
      stamp,
      verifyConsistent: () => {
        const jAfter = rollbackJournalActive(journalPath)
        if (jAfter.active || jAfter.sig !== journalInitial.sig) return false
        const wAfter = sourceFileState(walPath)
        if (!wAfter || (wAfter !== 'missing' && wAfter.size > 0)) return false
        const dAfter = sourceFileState(dbPath)
        return Boolean(dAfter && dAfter !== 'missing' && dAfter.sig === dbBeforeInit.sig)
      }
    }
  }

  // Non-empty WAL: stage into an isolated temp folder so we never write sidecar files into Orca's directory.
  const stageDir = mkdtempSync(join(tmpdir(), 'pt-agy-db-'))
  const stagedPath = join(stageDir, 'db.sqlite')
  const stagedWalPath = `${stagedPath}-wal`
  try {
    for (let attempt = 0; attempt < MAX_STAGE_ATTEMPTS; attempt++) {
      const jBefore = rollbackJournalActive(journalPath)
      if (jBefore.active) continue
      const dbBefore = sourceFileState(dbPath)
      const walBefore = sourceFileState(walPath)
      if (!dbBefore || dbBefore === 'missing' || !walBefore) {
        throw new Error('Unstable SQLite source during staging')
      }
      const walSize = walBefore === 'missing' ? 0 : walBefore.size
      if (dbBefore.size + walSize > MAX_STAGE_BYTES) {
        throw new Error('SQLite stage size exceeds cap')
      }
      const copiedMain = copyFileBounded(dbPath, stagedPath, MAX_STAGE_BYTES)
      if (walBefore !== 'missing') {
        copyFileBounded(walPath, stagedWalPath, MAX_STAGE_BYTES - copiedMain)
      } else {
        rmSync(stagedWalPath, { force: true })
      }
      const jAfter = rollbackJournalActive(journalPath)
      const dbAfter = sourceFileState(dbPath)
      const walAfter = sourceFileState(walPath)
      const walMatches =
        walBefore === 'missing'
          ? walAfter === 'missing'
          : Boolean(walAfter && walAfter !== 'missing' && walBefore.sig === walAfter.sig)
      if (
        !jAfter.active &&
        jAfter.sig === jBefore.sig &&
        dbAfter &&
        dbAfter !== 'missing' &&
        dbAfter.sig === dbBefore.sig &&
        walMatches
      ) {
        const walPart = walBefore !== 'missing' && walBefore.size > 0 ? `${walBefore.mtimeMs}:${walBefore.size}` : ''
        return {
          db: new DatabaseSync(stagedPath),
          cleanup: () => {
            try {
              rmSync(stageDir, { recursive: true, force: true })
            } catch {
              // Ignore temp cleanup failures.
            }
          },
          verifyConsistent: null,
          stamp: `${dbBefore.mtimeMs}:${dbBefore.size}|${walPart}`
        }
      }
      rmSync(stagedPath, { force: true })
      rmSync(stagedWalPath, { force: true })
    }
    throw new Error('SQLite source changed during staging')
  } catch (err) {
    try {
      rmSync(stageDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup failure.
    }
    throw err
  }
}

function parseOpenDatabase(db: SqliteDatabase): AgySqliteSnapshot {
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;')
  const generations: AgySqliteGeneration[] = []
  try {
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
      const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx) || 0
      const data = row.data
      if (!(data instanceof Uint8Array)) continue
      try {
        generations.push(decodeGeneration(idx, data))
      } catch {
        // Skip incomplete generation row.
      }
    }
  } catch {
    // Table may not exist in minimal DB.
  }

  const stepTimings = new Map<number, AgySqliteStepTiming>()
  const compactionSteps: number[] = []
  try {
    const cols = db
      .prepare('PRAGMA table_info(steps)')
      .all()
      .map((col) => String(col.name ?? ''))
    const hasStepType = cols.includes('step_type')
    const hasStatus = cols.includes('status')
    const hasPayload = cols.includes('step_payload')
    const sql = hasStepType
      ? `SELECT idx, step_type${hasStatus ? ', status' : ''}${hasPayload ? ', step_payload' : ''}, metadata FROM steps ORDER BY idx`
      : 'SELECT idx, metadata FROM steps ORDER BY idx'
    for (const row of db.prepare(sql).all()) {
      const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx) || 0
      if (row.metadata instanceof Uint8Array) {
        try {
          const meta = fields(row.metadata)
          stepTimings.set(idx, {
            createdMs: milliseconds(firstBytes(meta, 1)),
            finishedMs: milliseconds(firstBytes(meta, 7)),
            completedMs: milliseconds(firstBytes(meta, 8)),
            startedMs: milliseconds(firstBytes(meta, 32))
          })
        } catch {
          // Ignore malformed timing blob.
        }
      }
      if (hasStepType && Number(row.step_type) === 23) {
        const status = hasStatus && row.status != null ? Number(row.status) : null
        const payload = row.step_payload instanceof Uint8Array ? row.step_payload : null
        if (classifyCheckpoint(payload, status, hasStatus, hasPayload)) {
          compactionSteps.push(idx)
        }
      }
    }
  } catch {
    // Steps table may be absent.
  }

  let workspacePath: string | null = null
  let recordedBranch: string | null = null
  try {
    const metaRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get()
    if (metaRow?.data instanceof Uint8Array) {
      const wsInfo = decodeWorkspaceInfo(metaRow.data)
      workspacePath = wsInfo.path
      recordedBranch = wsInfo.branch
    }
  } catch {
    // Metadata blob optional.
  }

  return {
    generations,
    stepTimings,
    compactionSteps,
    workspacePath,
    recordedBranch
  }
}

/**
 * Safely reads an Antigravity conversation SQLite database without ever writing
 * sidecar files into Orca's/AGY's session folders. Returns null cleanly when
 * node:sqlite is unavailable, the file is missing, or a read fails.
 */
export function readAgySqliteReadOnly(dbPath: string): AgySqliteSnapshot | null {
  const DatabaseSync = loadDatabaseSync()
  if (!DatabaseSync || !dbPath || !existsSync(dbPath)) return null

  const dbState = sourceFileState(dbPath)
  const walState = sourceFileState(`${dbPath}-wal`)
  if (!dbState || dbState === 'missing') return null
  const walPart = walState && walState !== 'missing' && walState.size > 0 ? `${walState.mtimeMs}:${walState.size}` : ''
  const quickStamp = walState ? `${dbState.mtimeMs}:${dbState.size}|${walPart}` : null

  const cached = DB_CACHE.get(dbPath)
  if (quickStamp && cached && cached.stamp === quickStamp) {
    DB_CACHE.delete(dbPath)
    DB_CACHE.set(dbPath, cached)
    return cached.value
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let db: SqliteDatabase | undefined
    let cleanup: (() => void) | null = null
    let verifyConsistent: (() => boolean) | null = null
    let stamp = ''
    try {
      ({ db, cleanup, verifyConsistent, stamp } = openReadOnlyDatabase(DatabaseSync, dbPath))
      const value = parseOpenDatabase(db)
      if (verifyConsistent && !verifyConsistent()) {
        continue
      }
      DB_CACHE.delete(dbPath)
      if (DB_CACHE.size >= DB_CACHE_LIMIT) {
        const oldest = DB_CACHE.keys().next().value
        if (oldest !== undefined) DB_CACHE.delete(oldest)
      }
      DB_CACHE.set(dbPath, { stamp, value })
      return value
    } catch {
      return null
    } finally {
      try {
        db?.close()
      } catch {
        // Ignore close errors.
      }
      cleanup?.()
    }
  }

  return null
}
