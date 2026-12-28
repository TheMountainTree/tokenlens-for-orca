import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { createCodexParser } from './parsers'

const SAMPLE = 256

export interface CodexCursor {
  identity: string
  offset: number
  head: Buffer
  tail: Buffer
  unterminated: boolean
  append: ReturnType<typeof createCodexParser>
}

export class TransientRolloutReadError extends Error {
  readonly transient = true
  constructor(message: string) {
    super(message)
    this.name = 'TransientRolloutReadError'
  }
}

function readRange(fd: number, offset: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length)
  let n = 0
  while (n < length) {
    const got = readSync(fd, bytes, n, length - n, offset + n)
    if (!got) throw new TransientRolloutReadError('Rollout truncated during read')
    n += got
  }
  return bytes
}

function matches(fd: number, offset: number, sample: Buffer): boolean {
  const bytes = readRange(fd, offset, sample.length)
  return sample.every((b, i) => bytes[i] === b)
}

export function readCodexFile(
  options: Parameters<typeof createCodexParser>[0],
  previous?: CodexCursor
) {
  const path = options.sourceFilePath
  const fd = openSync(path, 'r')
  try {
    const st = fstatSync(fd)
    const identity = st.dev + ':' + st.ino
    let cursor = previous
    if (cursor && (cursor.identity !== identity || st.size <= cursor.offset ||
      !matches(fd, 0, cursor.head) || !matches(fd, cursor.offset - cursor.tail.length, cursor.tail))) {
      cursor = undefined
    }
    let start = cursor?.offset ?? 0
    let bytes = readRange(fd, start, st.size - start)
    if (cursor?.unterminated && bytes[0] !== 10 && bytes[0] !== 13) {
      cursor = undefined
      start = 0
      bytes = readRange(fd, 0, st.size)
    }

    // Retry an incomplete line from its first byte, including split UTF-8 sequences.
    let end = bytes.length
    const boundary = bytes.lastIndexOf(10) + 1
    if (boundary < end) {
      try {
        JSON.parse(bytes.subarray(boundary).toString('utf8'))
      } catch {
        end = boundary
      }
    }
    const offset = start + end
    const sample = Math.min(SAMPLE, offset)
    const next: CodexCursor = {
      identity, offset,
      // Copy only small samples, never pin the full read buffer in the cache.
      head: start >= SAMPLE && cursor ? cursor.head : readRange(fd, 0, sample),
      tail: readRange(fd, offset - sample, sample),
      unterminated: end > boundary || (end === 0 && Boolean(cursor?.unterminated)),
      append: cursor?.append ?? createCodexParser(options)
    }
    const after = statSync(path)
    if (after.ino !== st.ino || after.dev !== st.dev || after.size < st.size ||
        (after.size === st.size && after.mtimeMs !== st.mtimeMs)) {
      throw new TransientRolloutReadError('Rollout changed during read')
    }
    const parsed = next.append(bytes.subarray(0, end).toString('utf8'), st.mtimeMs)
    return { ...parsed, cursor: next, start }
  } finally {
    closeSync(fd)
  }
}
