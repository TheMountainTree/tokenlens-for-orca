// Minimal protobuf wire reader for local Antigravity SQLite blobs. Unknown fields are skipped.

export type ProtoValue = number | Uint8Array
export type ProtoFieldMap = Map<number, ProtoValue[]>

export function fields(bytes: Uint8Array | ArrayLike<number> | null | undefined): ProtoFieldMap {
  const data = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes ?? [])
  const result: ProtoFieldMap = new Map()
  let offset = 0

  const readVarint = (): bigint => {
    let value = 0n
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++]
      value |= BigInt(byte & 127) << shift
      if ((byte & 128) === 0) return value
    }
    throw new Error('Invalid protobuf varint')
  }

  while (offset < data.length) {
    const key = Number(readVarint())
    const fieldNumber = key >>> 3
    const wireType = key & 7
    if (!fieldNumber) throw new Error('Invalid protobuf field')

    let value: ProtoValue
    if (wireType === 0) {
      value = Number(BigInt.asIntN(64, readVarint()))
    } else if (wireType === 1 || wireType === 2 || wireType === 5) {
      const length = wireType === 2 ? Number(readVarint()) : wireType === 1 ? 8 : 4
      if (length < 0 || offset + length > data.length) {
        throw new Error('Truncated protobuf payload')
      }
      value = data.subarray(offset, offset + length)
      offset += length
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`)
    }

    let bucket = result.get(fieldNumber)
    if (!bucket) {
      bucket = []
      result.set(fieldNumber, bucket)
    }
    bucket.push(value)
  }

  return result
}

export function firstNumber(map: ProtoFieldMap, fieldNumber: number, fallback = 0): number {
  const val = map.get(fieldNumber)?.[0]
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

export function firstBytes(map: ProtoFieldMap, fieldNumber: number): Uint8Array | null {
  const val = map.get(fieldNumber)?.[0]
  return val instanceof Uint8Array ? val : null
}

export function nested(map: ProtoFieldMap, fieldNumber: number): ProtoFieldMap {
  const raw = firstBytes(map, fieldNumber)
  return raw ? fields(raw) : new Map()
}

export function readString(map: ProtoFieldMap, fieldNumber: number): string {
  const raw = firstBytes(map, fieldNumber)
  if (!raw || raw.length === 0) return ''
  return Buffer.from(raw).toString('utf8')
}

export function milliseconds(bytes: Uint8Array | null): number | null {
  if (!bytes || bytes.length === 0) return null
  const map = fields(bytes)
  return firstNumber(map, 1, 0) * 1000 + firstNumber(map, 2, 0) / 1e6
}
