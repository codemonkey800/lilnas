import type { Client } from 'minio'

export interface RangeReader {
  /** Total size in bytes, or null when unknown. */
  size(): Promise<number | null>
  read(offset: number, length: number): Promise<Uint8Array>
}

export const DISCORD_MEDIA_HOSTS = [
  'cdn.discordapp.com',
  'media.discordapp.net',
] as const

const DEFAULT_MAX_READS = 32
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 10_000

/** Bytes of a box header that every box has: 32-bit size + 4-char type. */
const BOX_HEADER_BYTES = 8
/** Extra bytes after the header when the size is the 64-bit form. */
const LARGE_SIZE_BYTES = 8
/**
 * `mvhd` after its header: version/flags (4), then for version 1 two 64-bit
 * times, a 32-bit timescale and a 64-bit duration (4 + 8 + 8 + 4 + 8 = 32).
 */
const MVHD_BODY_BYTES = 32

class LimitReached extends Error {}

interface BoxHeader {
  type: string
  /** Offset of the first byte after the box. */
  end: number
  /** Offset of the first byte of the box's payload. */
  payload: number
}

/**
 * Seconds from the movie header of an MP4 or MOV; null when it is neither, or
 * a limit was hit.
 *
 * Only box headers and the `mvhd` box are read, never `mdat`: each top-level
 * box is skipped by its declared size until `moov` is found, which is often
 * after a large `mdat`.
 */
export async function readMp4DurationSec(
  reader: RangeReader,
  limits: { maxReads?: number; maxBytes?: number } = {},
): Promise<number | null> {
  const maxReads = limits.maxReads ?? DEFAULT_MAX_READS
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES
  let reads = 0
  let bytes = 0

  const read = async (offset: number, length: number): Promise<DataView> => {
    if (reads >= maxReads || bytes + length > maxBytes) throw new LimitReached()
    reads += 1
    bytes += length
    const data = await reader.read(offset, length)
    return new DataView(data.buffer, data.byteOffset, data.byteLength)
  }

  /** Reads the header of the box at `offset`; null when it is not a box. */
  const readHeader = async (
    offset: number,
    parentEnd: number,
  ): Promise<BoxHeader | null> => {
    const head = await read(offset, BOX_HEADER_BYTES)
    if (head.byteLength < BOX_HEADER_BYTES) return null

    const size32 = head.getUint32(0)
    const type = String.fromCharCode(
      head.getUint8(4),
      head.getUint8(5),
      head.getUint8(6),
      head.getUint8(7),
    )

    if (size32 === 0) {
      return { type, end: parentEnd, payload: offset + BOX_HEADER_BYTES }
    }
    if (size32 !== 1) {
      if (size32 < BOX_HEADER_BYTES) return null
      return { type, end: offset + size32, payload: offset + BOX_HEADER_BYTES }
    }

    const large = await read(offset + BOX_HEADER_BYTES, LARGE_SIZE_BYTES)
    if (large.byteLength < LARGE_SIZE_BYTES) return null
    const size64 = large.getBigUint64(0)
    const headerBytes = BOX_HEADER_BYTES + LARGE_SIZE_BYTES
    if (
      size64 < BigInt(headerBytes) ||
      size64 > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return null
    }
    return {
      type,
      end: offset + Number(size64),
      payload: offset + headerBytes,
    }
  }

  const readMvhdSeconds = async (payload: number): Promise<number | null> => {
    const body = await read(payload, MVHD_BODY_BYTES)
    if (body.byteLength < 1) return null

    const version = body.getUint8(0)
    let timescale: number
    let duration: number
    let unknown: boolean
    if (version === 0) {
      // version/flags (4), creation (4), modification (4), timescale, duration
      if (body.byteLength < 20) return null
      timescale = body.getUint32(12)
      duration = body.getUint32(16)
      unknown = duration === 0xffffffff
    } else if (version === 1) {
      // version/flags (4), creation (8), modification (8), timescale, duration
      if (body.byteLength < 32) return null
      timescale = body.getUint32(20)
      const duration64 = body.getBigUint64(24)
      duration = Number(duration64)
      unknown = duration64 === 0xffffffffffffffffn
    } else {
      return null
    }

    // Fragmented MP4s (empty_moov, OBS, DASH remuxes) write 0 here, and an
    // all-ones value means "unknown": neither is a length we can price from.
    if (timescale === 0 || duration === 0 || unknown) return null
    return duration / timescale
  }

  const findMvhd = async (moov: BoxHeader): Promise<number | null> => {
    let offset = moov.payload
    while (offset < moov.end) {
      const child = await readHeader(offset, moov.end)
      if (!child) return null
      if (child.type === 'mvhd') return readMvhdSeconds(child.payload)
      if (child.end <= offset) return null
      offset = child.end
    }
    return null
  }

  try {
    const total = await reader.size()
    const fileEnd = total ?? Number.POSITIVE_INFINITY

    let offset = 0
    let first = true
    while (offset < fileEnd) {
      const box = await readHeader(offset, fileEnd)
      if (!box) return null

      if (first && box.type !== 'ftyp') return null
      first = false

      if (box.type === 'moov') return await findMvhd(box)
      if (box.end <= offset) return null
      offset = box.end
    }
    return null
  } catch (err) {
    if (err instanceof LimitReached) return null
    throw err
  }
}

function parseContentRangeTotal(header: string | null): number | null {
  const match = header?.match(/^bytes\s+\d+-\d+\/(\d+)$/i)
  return match ? Number(match[1]) : null
}

/**
 * Range reader over https for a fixed set of hosts.
 *
 * This is the only place the bot reads media over HTTP, and it exists for
 * Discord's CDN: never pass it a host list built from user text.
 */
export function httpRangeReader(
  url: string,
  opts: { allowedHosts: readonly string[]; timeoutMs?: number },
): RangeReader {
  const parsed = new URL(url)
  const allowed = opts.allowedHosts.map(host => host.toLowerCase())
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-https media URL: ${parsed.protocol}`)
  }
  if (!allowed.includes(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing media host: ${parsed.hostname}`)
  }
  if (parsed.port || parsed.username || parsed.password) {
    throw new Error('Refusing media URL with a port or credentials')
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let knownSize: number | null = null

  return {
    async size() {
      if (knownSize !== null) return knownSize

      const res = await fetch(parsed, {
        method: 'HEAD',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`HEAD failed with status ${res.status}`)

      const length = res.headers.get('content-length')
      if (length === null || !/^\d+$/.test(length)) return null
      knownSize = Number(length)
      return knownSize
    },

    async read(offset, length) {
      if (length <= 0) return new Uint8Array(0)

      const res = await fetch(parsed, {
        method: 'GET',
        redirect: 'error',
        headers: { Range: `bytes=${offset}-${offset + length - 1}` },
        signal: AbortSignal.timeout(timeoutMs),
      })

      // Past the end of the file.
      if (res.status === 416) return new Uint8Array(0)
      // A server that ignores Range would send the whole file.
      if (res.status !== 206) {
        throw new Error(`Range request failed with status ${res.status}`)
      }

      const total = parseContentRangeTotal(res.headers.get('content-range'))
      if (total !== null) knownSize = total

      const data = new Uint8Array(await res.arrayBuffer())
      return data.byteLength > length ? data.subarray(0, length) : data
    },
  }
}

/** Range reader over an object in our own storage. */
export function objectRangeReader(
  client: Pick<Client, 'statObject' | 'getPartialObject'>,
  bucket: string,
  key: string,
): RangeReader {
  return {
    async size() {
      const stat = await client.statObject(bucket, key)
      return stat.size
    },

    async read(offset, length) {
      if (length <= 0) return new Uint8Array(0)

      const stream = await client.getPartialObject(bucket, key, offset, length)
      const chunks: Buffer[] = []
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const data = Buffer.concat(chunks)
      return new Uint8Array(
        data.buffer,
        data.byteOffset,
        Math.min(data.byteLength, length),
      )
    },
  }
}
