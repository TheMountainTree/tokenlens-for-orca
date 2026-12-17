import { readFileSync } from 'node:fs'

// Harness v4 appends independent Zstandard frames. Node versions differ in
// whether a synchronous decode consumes one frame or the whole stream.
export function readDsh(path: string): string {
  if (!path.endsWith('.zstd')) return readFileSync(path, 'utf8')
  const zlib = process.getBuiltinModule?.('node:zlib') as {
    zstdDecompressSync?: (buf: Uint8Array, opts: { info: true; maxOutputLength: number }) =>
      { buffer: Buffer; engine: { bytesWritten: number } }
  } | undefined
  if (!zlib?.zstdDecompressSync) throw new Error('DSH requires Node Zstandard support')
  const bytes = readFileSync(path)
  const chunks: string[] = []
  let budget = 128 * 1024 * 1024
  for (let i = 0; i < bytes.length;) {
    const { buffer, engine } = zlib.zstdDecompressSync(bytes.subarray(i), { info: true, maxOutputLength: budget })
    if (!(engine.bytesWritten > 0)) throw new Error('Invalid DSH frame')
    i += engine.bytesWritten
    budget -= buffer.length
    chunks.push(buffer.toString('utf8'))
  }
  return chunks.join('')
}

// Handle both individual deltas and batched fragments, ignoring empty stream markers.
export function firstDshOutput(stream: unknown): number | undefined {
  if (!Array.isArray(stream)) return
  for (const part of stream) {
    const delta = part?.chunk
    if (Number.isFinite(part?.time) && (
      (['text-delta', 'reasoning-delta'].includes(delta?.type) && delta.text) ||
      (delta?.type === 'tool-call-delta' && (delta.argumentsDelta || delta.name))
    )) return part.time
    if (!Number.isFinite(part?.time0)) continue
    if (part.type === 'tool-call-chunks' && part.name) return part.time0
    const fragments = part.args ?? part.texts
    if (!Array.isArray(fragments)) continue
    let time = part.time0
    for (let i = 0; i < fragments.length; i++) {
      if (i && !Number.isFinite(part.dt?.[i - 1])) break
      if (i) time += part.dt[i - 1]
      if (typeof fragments[i] === 'string' && fragments[i].length) return time
    }
  }
}
