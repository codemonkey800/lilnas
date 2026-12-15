import { Readable } from 'node:stream'

import {
  DISCORD_MEDIA_HOSTS,
  httpRangeReader,
  objectRangeReader,
  RangeReader,
  readMp4DurationSec,
} from 'src/generation/media/media-duration'

const ascii = (text: string) => Array.from(text, c => c.charCodeAt(0))
const u32 = (n: number) => [
  (n >>> 24) & 0xff,
  (n >>> 16) & 0xff,
  (n >>> 8) & 0xff,
  n & 0xff,
]
const u64 = (n: number) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)]

const box = (type: string, payload: number[]) => [
  ...u32(8 + payload.length),
  ...ascii(type),
  ...payload,
]
const largeBox = (type: string, payload: number[]) => [
  ...u32(1),
  ...ascii(type),
  ...u64(16 + payload.length),
  ...payload,
]

const ftyp = () =>
  box('ftyp', [...ascii('isom'), ...u32(512), ...ascii('isom')])
const mvhdV0 = (timescale: number, duration: number) =>
  box('mvhd', [
    0,
    0,
    0,
    0,
    ...u32(0),
    ...u32(0),
    ...u32(timescale),
    ...u32(duration),
  ])
const mvhdV1 = (timescale: number, duration: number) =>
  box('mvhd', [
    1,
    0,
    0,
    0,
    ...u64(0),
    ...u64(0),
    ...u32(timescale),
    ...u64(duration),
  ])
const moov = (...children: number[][]) => box('moov', children.flat())

interface Segment {
  offset: number
  bytes: number[]
}

/** In-memory reader over (possibly sparse) segments that records its reads. */
class MemoryReader implements RangeReader {
  readonly reads: { offset: number; length: number }[] = []

  constructor(
    private readonly segments: Segment[],
    private readonly total: number | null,
  ) {}

  size() {
    return Promise.resolve(this.total)
  }

  read(offset: number, length: number) {
    this.reads.push({ offset, length })
    const end =
      this.total === null
        ? offset + length
        : Math.min(offset + length, this.total)
    const out = new Uint8Array(Math.max(0, end - offset))
    for (const { offset: start, bytes } of this.segments) {
      bytes.forEach((byte, i) => {
        const at = start + i - offset
        if (at >= 0 && at < out.length) out[at] = byte
      })
    }
    return Promise.resolve(out)
  }

  /** True when any read touched [from, to). */
  touched(from: number, to: number) {
    return this.reads.some(r => r.offset < to && r.offset + r.length > from)
  }
}

const fileOf = (...parts: number[][]) => {
  const bytes = parts.flat()
  return new MemoryReader([{ offset: 0, bytes }], bytes.length)
}

describe('readMp4DurationSec', () => {
  it('reads a version 0 movie header', async () => {
    const reader = fileOf(ftyp(), moov(mvhdV0(1000, 12_500)))
    await expect(readMp4DurationSec(reader)).resolves.toBe(12.5)
  })

  it('reads a version 1 movie header with a 64-bit duration', async () => {
    const duration = 2 ** 32 + 600
    const reader = fileOf(ftyp(), moov(mvhdV1(600, duration)))
    await expect(readMp4DurationSec(reader)).resolves.toBe(duration / 600)
  })

  it('returns null for a fragmented movie header with duration 0', async () => {
    const reader = fileOf(ftyp(), moov(mvhdV0(1000, 0)))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null for a version 1 movie header with duration 0', async () => {
    const reader = fileOf(ftyp(), moov(mvhdV1(600, 0)))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null for an unknown (all ones) version 0 duration', async () => {
    const reader = fileOf(ftyp(), moov(mvhdV0(1000, 0xffffffff)))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null for an unknown (all ones) version 1 duration', async () => {
    const mvhd = box('mvhd', [
      1,
      0,
      0,
      0,
      ...u64(0),
      ...u64(0),
      ...u32(600),
      ...Array<number>(8).fill(0xff),
    ])
    const reader = fileOf(ftyp(), moov(mvhd))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('finds mvhd after other boxes inside moov', async () => {
    const reader = fileOf(
      ftyp(),
      moov(box('udta', [1, 2, 3, 4]), mvhdV0(90_000, 450_000)),
    )
    await expect(readMp4DurationSec(reader)).resolves.toBe(5)
  })

  it('skips a declared-huge mdat to a moov at the end without reading it', async () => {
    const ftypBytes = ftyp()
    const mdatSize = 3_000_000_000
    const mdatHeader = [...u32(mdatSize), ...ascii('mdat')]
    const moovOffset = ftypBytes.length + mdatSize
    const moovBytes = moov(mvhdV0(1000, 42_000))
    const reader = new MemoryReader(
      [
        { offset: 0, bytes: ftypBytes },
        { offset: ftypBytes.length, bytes: mdatHeader },
        { offset: moovOffset, bytes: moovBytes },
      ],
      moovOffset + moovBytes.length,
    )

    await expect(readMp4DurationSec(reader)).resolves.toBe(42)
    // Header reads at the mdat's start are fine; its payload is never read.
    expect(reader.touched(ftypBytes.length + 8, moovOffset)).toBe(false)
  })

  it('walks a box with a 64-bit size', async () => {
    const ftypBytes = ftyp()
    const mdat = largeBox('mdat', new Array(100).fill(7))
    const reader = fileOf(ftypBytes, mdat, moov(mvhdV0(10, 55)))
    await expect(readMp4DurationSec(reader)).resolves.toBe(5.5)
    expect(
      reader.touched(ftypBytes.length + 16, ftypBytes.length + mdat.length),
    ).toBe(false)
  })

  it('reads a moov whose 64-bit size is declared', async () => {
    const children = mvhdV0(1000, 3000)
    const reader = fileOf(ftyp(), largeBox('moov', children))
    await expect(readMp4DurationSec(reader)).resolves.toBe(3)
  })

  it('treats a size of 0 on moov as running to the end of the file', async () => {
    const reader = fileOf(
      ftyp(),
      [0, 0, 0, 0, ...ascii('moov')],
      mvhdV0(1000, 9000),
    )
    await expect(readMp4DurationSec(reader)).resolves.toBe(9)
  })

  it('works when the total size is unknown', async () => {
    const bytes = [...ftyp(), ...moov(mvhdV0(1000, 2000))]
    const reader = new MemoryReader([{ offset: 0, bytes }], null)
    await expect(readMp4DurationSec(reader)).resolves.toBe(2)
  })

  it('returns null when the first box is not ftyp', async () => {
    const reader = fileOf(box('free', [0, 0, 0, 0]), moov(mvhdV0(1000, 2000)))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null for a file that is not an MP4', async () => {
    const reader = fileOf(ascii('GIF89a' + 'x'.repeat(40)))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null for an empty file', async () => {
    await expect(readMp4DurationSec(fileOf([]))).resolves.toBeNull()
  })

  it('returns null when the file is truncated before moov', async () => {
    const reader = fileOf(ftyp(), box('mdat', [1, 2, 3]).slice(0, 10))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null when mvhd is truncated', async () => {
    const reader = fileOf(ftyp(), moov(mvhdV0(1000, 2000)).slice(0, -6))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null when moov has no mvhd', async () => {
    const reader = fileOf(ftyp(), moov(box('udta', [1, 2, 3, 4])))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null for a timescale of 0', async () => {
    const reader = fileOf(ftyp(), moov(mvhdV0(0, 2000)))
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('returns null for a box smaller than its own header', async () => {
    const reader = fileOf(ftyp(), [...u32(4), ...ascii('junk')])
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
  })

  it('stops after maxReads', async () => {
    const reader = fileOf(
      ftyp(),
      box('free', [0, 0]),
      box('free', [0, 0]),
      moov(mvhdV0(1000, 2000)),
    )
    await expect(
      readMp4DurationSec(reader, { maxReads: 3 }),
    ).resolves.toBeNull()
    expect(reader.reads).toHaveLength(3)
    await expect(
      readMp4DurationSec(
        fileOf(ftyp(), box('free', [0, 0]), moov(mvhdV0(1000, 2000))),
        {
          maxReads: 5,
        },
      ),
    ).resolves.toBe(2)
  })

  it('stops before reading past maxBytes', async () => {
    const reader = fileOf(ftyp(), moov(mvhdV0(1000, 2000)))
    await expect(
      readMp4DurationSec(reader, { maxBytes: 20 }),
    ).resolves.toBeNull()
    expect(
      reader.reads.reduce((sum, r) => sum + r.length, 0),
    ).toBeLessThanOrEqual(20)
  })

  it('stops on a file made of endless tiny boxes', async () => {
    const reader = fileOf(
      ftyp(),
      ...Array.from({ length: 100 }, () => box('free', [])),
    )
    await expect(readMp4DurationSec(reader)).resolves.toBeNull()
    expect(reader.reads.length).toBeLessThanOrEqual(32)
  })

  it('propagates reader errors', async () => {
    const reader: RangeReader = {
      size: () => Promise.reject(new Error('boom')),
      read: () => Promise.resolve(new Uint8Array(0)),
    }
    await expect(readMp4DurationSec(reader)).rejects.toThrow('boom')
  })
})

describe('httpRangeReader', () => {
  const url = 'https://cdn.discordapp.com/attachments/1/2/clip.mp4?ex=abc'
  const opts = { allowedHosts: DISCORD_MEDIA_HOSTS }
  let fetchMock: jest.Mock

  beforeEach(() => {
    fetchMock = jest.fn()
    global.fetch = fetchMock as unknown as typeof fetch
  })

  const partial = (bytes: number[], range: string) =>
    new Response(new Uint8Array(bytes), {
      status: 206,
      headers: { 'content-range': range },
    })

  it('refuses http before any request', () => {
    expect(() =>
      httpRangeReader('http://cdn.discordapp.com/a/b.mp4', opts),
    ).toThrow(/https/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a host off the list before any request', () => {
    expect(() => httpRangeReader('https://example.com/b.mp4', opts)).toThrow(
      /host/,
    )
    expect(() =>
      httpRangeReader('https://cdn.discordapp.com.evil.io/b.mp4', opts),
    ).toThrow(/host/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a port or credentials', () => {
    expect(() =>
      httpRangeReader('https://cdn.discordapp.com:8443/b.mp4', opts),
    ).toThrow()
    expect(() =>
      httpRangeReader('https://u:p@cdn.discordapp.com/b.mp4', opts),
    ).toThrow()
  })

  it('accepts the listed hosts regardless of case', () => {
    expect(() =>
      httpRangeReader('https://MEDIA.discordapp.net/a/b.mp4', opts),
    ).not.toThrow()
  })

  it('sends a Range header, errors on redirects and times out', async () => {
    fetchMock.mockResolvedValue(partial([1, 2, 3], 'bytes 10-12/500'))
    const data = await httpRangeReader(url, opts).read(10, 3)

    expect([...data]).toEqual([1, 2, 3])
    const [target, init] = fetchMock.mock.calls[0] as [URL, RequestInit]
    expect(String(target)).toBe(url)
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { Range: 'bytes=10-12' },
    })
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('learns the size from Content-Range without a HEAD', async () => {
    fetchMock.mockResolvedValue(partial([1], 'bytes 0-0/500'))
    const reader = httpRangeReader(url, opts)
    await reader.read(0, 1)

    await expect(reader.size()).resolves.toBe(500)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to a HEAD for the size', async () => {
    fetchMock.mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: { 'content-length': '1234' },
      }),
    )
    const reader = httpRangeReader(url, opts)

    await expect(reader.size()).resolves.toBe(1234)
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'HEAD',
      redirect: 'error',
    })
  })

  it('reports an unknown size as null and a failed HEAD as an error', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }))
    await expect(httpRangeReader(url, opts).size()).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(httpRangeReader(url, opts).size()).rejects.toThrow(/404/)
  })

  it('returns nothing past the end of the file', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 416 }))
    const data = await httpRangeReader(url, opts).read(900, 16)
    expect(data).toHaveLength(0)
  })

  it('refuses a server that ignores Range', async () => {
    fetchMock.mockResolvedValue(
      new Response(new Uint8Array(40), { status: 200 }),
    )
    await expect(httpRangeReader(url, opts).read(0, 16)).rejects.toThrow(/200/)
  })

  it('never returns more than was asked for', async () => {
    fetchMock.mockResolvedValue(partial([1, 2, 3, 4, 5], 'bytes 0-4/9'))
    const data = await httpRangeReader(url, opts).read(0, 3)
    expect([...data]).toEqual([1, 2, 3])
  })

  it('propagates a redirect error', async () => {
    fetchMock.mockRejectedValue(new TypeError('unexpected redirect'))
    await expect(httpRangeReader(url, opts).read(0, 8)).rejects.toThrow(
      /redirect/,
    )
  })
})

describe('objectRangeReader', () => {
  const fakeClient = (bytes: number[]) => {
    const statObject = jest.fn().mockResolvedValue({ size: bytes.length })
    const getPartialObject = jest
      .fn()
      .mockImplementation(
        (_b: string, _k: string, offset: number, length: number) =>
          Promise.resolve(
            Readable.from([
              Buffer.from(bytes.slice(offset, offset + Math.floor(length / 2))),
              Buffer.from(
                bytes.slice(offset + Math.floor(length / 2), offset + length),
              ),
            ]),
          ),
      )
    return { statObject, getPartialObject }
  }

  it('takes the size from statObject', async () => {
    const client = fakeClient([1, 2, 3, 4])
    const reader = objectRangeReader(client, 'bucket', 'a/b.mp4')

    await expect(reader.size()).resolves.toBe(4)
    expect(client.statObject).toHaveBeenCalledWith('bucket', 'a/b.mp4')
  })

  it('joins the chunks of a partial read', async () => {
    const client = fakeClient([0, 1, 2, 3, 4, 5, 6, 7])
    const reader = objectRangeReader(client, 'bucket', 'a/b.mp4')

    const data = await reader.read(2, 4)
    expect([...data]).toEqual([2, 3, 4, 5])
    expect(client.getPartialObject).toHaveBeenCalledWith(
      'bucket',
      'a/b.mp4',
      2,
      4,
    )
  })

  it('reads a duration through the client', async () => {
    const bytes = [...ftyp(), ...moov(mvhdV0(1000, 7000))]
    const reader = objectRangeReader(fakeClient(bytes), 'b', 'k.mp4')
    await expect(readMp4DurationSec(reader)).resolves.toBe(7)
  })
})
