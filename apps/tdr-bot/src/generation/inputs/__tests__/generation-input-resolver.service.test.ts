import { AIMessage, HumanMessage } from '@langchain/core/messages'
import { Logger } from '@nestjs/common'
import { DiscordAPIError } from 'discord.js'

import { GenerationInput } from 'src/generation/generation.types'
import {
  GenerationInputResolver,
  InputError,
} from 'src/generation/inputs/generation-input-resolver.service'
import { GenerationJob } from 'src/generation/jobs/generation-jobs.repository'
import type { MessageMedia, StoredMedia } from 'src/messages/message-media'

jest.mock('discord.js', () => ({
  Client: class Client {},
  DiscordAPIError: class DiscordAPIError extends Error {
    constructor(readonly code: number) {
      super('Discord API Error')
    }
  },
}))

const USER = '111111111111111111'
const OTHER = '222222222222222222'
const CHANNEL = '333333333333333333'
const STORAGE = 'https://storage.test'
const GONE = 'that attachment is gone, attach it again'
const DISCORD_CLIP = 'https://cdn.discordapp.com/attachments/1/2/clip.mp4?ex=a'

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function stored(id: string, over: Partial<StoredMedia> = {}): StoredMedia {
  return {
    origin: 'attachment',
    kind: 'image',
    name: `${id}.png`,
    contentType: 'image/png',
    sizeBytes: 10,
    channelId: CHANNEL,
    messageId: `m-${id}`,
    attachmentId: id,
    ...over,
  }
}

function media(id: string, over: Partial<MessageMedia> = {}): MessageMedia {
  return {
    ...stored(id),
    url: `https://cdn.discordapp.com/attachments/1/${id}/${id}.png`,
    ...over,
  }
}

function said(...items: StoredMedia[]): HumanMessage {
  return new HumanMessage({
    content: 'look',
    additional_kwargs: { media: items },
  })
}

/** A history message as the orchestrator stores it, stamped with its sender. */
function sentBy(senderId: string, ...items: StoredMedia[]): HumanMessage {
  return new HumanMessage({
    content: 'look',
    additional_kwargs: { senderId, media: items },
  })
}

function job(
  id: string,
  over: Partial<GenerationJob> = {},
  files = 1,
): GenerationJob {
  return {
    id,
    model: 'flux-test',
    promptSummary: `prompt of ${id}`,
    outputs: Array.from({ length: files }, (_, i) => ({
      sourceUrl: `https://cdn.muapi.ai/${id}-${i}.png`,
      bucket: 'generations',
      key: `${id}/${i}.png`,
      publicUrl: `${STORAGE}/generations/${id}/${i}.png`,
      contentType: 'image/png',
      sizeBytes: 5,
      kind: 'image' as const,
    })),
    ...over,
  } as GenerationJob
}

function clip(over: Partial<GenerationInput> = {}): GenerationInput {
  return {
    ref: 'A1',
    kind: 'video',
    source: 'attachment',
    url: DISCORD_CLIP,
    ...over,
  }
}

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length, 0)
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, payload])
}

/** The smallest MP4 with a movie header: `seconds` at a timescale of 1000. */
function mp4(seconds: number): Buffer {
  const mvhd = Buffer.alloc(32)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(seconds * 1000, 16)
  return Buffer.concat([
    box('ftyp', Buffer.alloc(8)),
    box('moov', box('mvhd', mvhd)),
  ])
}

const discordError = (code: number): Error =>
  new (DiscordAPIError as unknown as new (code: number) => Error)(code)

/* -------------------------------------------------------------------------- */
/* Fakes                                                                      */
/* -------------------------------------------------------------------------- */

interface FakeMessage {
  author: { id: string }
  attachments: Map<string, { url: string }>
}

function message(
  authorId: string,
  attachments: Record<string, string> = {},
): FakeMessage {
  return {
    author: { id: authorId },
    attachments: new Map(
      Object.entries(attachments).map(([id, url]) => [id, { url }]),
    ),
  }
}

function setup() {
  const messages = new Map<string, FakeMessage>()
  const fetchMessage = jest.fn(
    async ({ message: id }: { message: string; force?: boolean }) => {
      const found = messages.get(id)
      if (!found) throw discordError(10008)
      return found
    },
  )
  const fetchChannel = jest.fn(async () => ({
    isTextBased: () => true,
    messages: { fetch: fetchMessage },
  }))

  const objects = new Map<string, Buffer>()
  const find = (bucket: string, key: string) => {
    const found = objects.get(`${bucket}/${key}`)
    if (!found) {
      throw Object.assign(new Error('Not Found'), { code: 'NotFound' })
    }
    return found
  }
  const minio = {
    statObject: jest.fn(async (bucket: string, key: string) => ({
      size: find(bucket, key).length,
    })),
    getPartialObject: jest.fn(
      async (bucket: string, key: string, offset: number, length: number) =>
        (async function* () {
          yield find(bucket, key).subarray(offset, offset + length)
        })(),
    ),
  }

  const jobs = {
    findByDeliveryMessageId: jest
      .fn<Promise<GenerationJob | null>, [string]>()
      .mockResolvedValue(null),
    recentCompleted: jest
      .fn<Promise<GenerationJob[]>, [string, number]>()
      .mockResolvedValue([]),
  }

  const resolver = new GenerationInputResolver(
    jobs as never,
    { channels: { fetch: fetchChannel } } as never,
    minio as never,
  )

  const available = (
    over: Partial<Parameters<GenerationInputResolver['available']>[0]> = {},
  ) =>
    resolver.available({
      text: '',
      media: [],
      history: [],
      channelId: CHANNEL,
      userId: USER,
      ...over,
    })

  return {
    resolver,
    available,
    jobs,
    minio,
    objects,
    messages,
    fetchChannel,
    fetchMessage,
  }
}

/** Serves `file` to range requests, like Discord's CDN. */
function serve(file: Buffer) {
  return jest
    .spyOn(global, 'fetch')
    .mockImplementation(async (_input, init) => {
      if (init?.method === 'HEAD') {
        return new Response(null, {
          headers: { 'content-length': String(file.length) },
        })
      }
      const range = new Headers(init?.headers).get('range') ?? ''
      const [from, to] = range.replace('bytes=', '').split('-').map(Number)
      return new Response(new Uint8Array(file.subarray(from, to + 1)), {
        status: 206,
      })
    })
}

const refs = (inputs: GenerationInput[]) => inputs.map(input => input.ref)

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

describe('GenerationInputResolver', () => {
  const saved = process.env.MINIO_PUBLIC_URL

  beforeEach(() => {
    process.env.MINIO_PUBLIC_URL = STORAGE
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined)
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('no network'))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (saved === undefined) delete process.env.MINIO_PUBLIC_URL
    else process.env.MINIO_PUBLIC_URL = saved
  })

  describe('available', () => {
    it('lists the groups in order, each numbered from 1', async () => {
      const { available, messages, jobs } = setup()
      messages.set('m-h1', message(USER))
      jobs.recentCompleted.mockResolvedValue([job('j1', {}, 2), job('j2')])

      const inputs = await available({
        text: 'mix https://example.com/a.jpg and https://example.com/b.mp4',
        media: [
          media('a1'),
          media('a2'),
          media('r1', { origin: 'reply' }),
          media('r2', { origin: 'reply' }),
        ],
        history: [said(stored('h1'))],
      })

      expect(refs(inputs)).toEqual([
        'A1',
        'A2',
        'R1',
        'R2',
        'L1',
        'L2',
        'H1',
        'P1',
        'P2',
        'P3',
      ])
      expect(inputs[0]).toEqual({
        ref: 'A1',
        kind: 'image',
        source: 'attachment',
        url: media('a1').url,
        name: 'a1.png',
        contentType: 'image/png',
        sizeBytes: 10,
        discord: {
          channelId: CHANNEL,
          messageId: 'm-a1',
          attachmentId: 'a1',
        },
      })
      expect(inputs[2]).toMatchObject({ source: 'reply' })
      expect(jobs.recentCompleted).toHaveBeenCalledWith(CHANNEL, 3)
      expect(inputs[7]).toEqual({
        ref: 'P1',
        kind: 'image',
        source: 'result',
        url: `${STORAGE}/generations/j1/0.png`,
        name: 'flux-test: prompt of j1',
        contentType: 'image/png',
        sizeBytes: 5,
        jobId: 'j1',
        outputIndex: 0,
      })
      expect(inputs[8]).toMatchObject({ jobId: 'j1', outputIndex: 1 })
    })

    it('offers the job’s outputs for a reply to a delivery message', async () => {
      const { available, jobs } = setup()
      jobs.findByDeliveryMessageId.mockResolvedValue(job('j1', {}, 2))

      const inputs = await available({
        media: [media('r1', { origin: 'reply' })],
        replyTo: {
          messageId: 'delivery',
          content: `here ${STORAGE}/generations/j1/0.png`,
          fromBot: true,
        },
      })

      expect(jobs.findByDeliveryMessageId).toHaveBeenCalledWith('delivery')
      // the delivery's own link to a file is not offered a second time
      expect(inputs).toMatchObject([
        { ref: 'R1', source: 'result', jobId: 'j1', outputIndex: 0 },
        { ref: 'R2', source: 'result', jobId: 'j1', outputIndex: 1 },
      ])
    })

    it('offers the attachments of any other bot message', async () => {
      const { available } = setup()

      const inputs = await available({
        media: [media('r1', { origin: 'reply' })],
        replyTo: { messageId: 'x', content: '', fromBot: true },
      })

      expect(inputs).toMatchObject([{ ref: 'R1', source: 'reply' }])
    })

    it('takes links from the message and the replied-to one, by kind', async () => {
      const { available, jobs } = setup()

      const inputs = await available({
        text: 'https://a.test/cat.png https://youtube.test/watch?v=1',
        replyTo: {
          messageId: 'x',
          content: 'https://a.test/dog.mp4 and https://a.test/cat.png',
          fromBot: false,
        },
      })

      expect(inputs).toEqual([
        {
          ref: 'L1',
          kind: 'image',
          source: 'link',
          url: 'https://a.test/cat.png',
          name: 'https://a.test/cat.png',
        },
        {
          ref: 'L2',
          kind: 'page',
          source: 'page',
          url: 'https://youtube.test/watch?v=1',
          name: 'https://youtube.test/watch?v=1',
        },
        {
          ref: 'L3',
          kind: 'video',
          source: 'link',
          url: 'https://a.test/dog.mp4',
          name: 'https://a.test/dog.mp4',
        },
      ])
      expect(jobs.findByDeliveryMessageId).not.toHaveBeenCalled()
      expect(global.fetch).not.toHaveBeenCalled()
    })

    it('offers this user’s 5 newest earlier media, without URLs', async () => {
      const { available, messages } = setup()
      for (const id of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7']) {
        messages.set(`m-${id}`, message(USER))
      }
      messages.set('m-theirs', message(OTHER))

      const inputs = await available({
        history: [
          said(stored('h1')),
          said(stored('h2')),
          said(stored('h3'), stored('h4')),
          new AIMessage('ok'),
          said(stored('h5')),
          said(stored('h6')),
          said(stored('theirs')),
          said(stored('deleted')),
          said(stored('h7')),
        ],
      })

      expect(inputs.map(input => input.discord?.attachmentId)).toEqual([
        'h7',
        'h6',
        'h5',
        'h3',
        'h4',
      ])
      expect(refs(inputs)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5'])
      expect(inputs.every(input => input.source === 'history')).toBe(true)
      expect(inputs.some(input => 'url' in input)).toBe(false)
    })

    it('offers what the user reached by replying to someone else', async () => {
      const { available, messages, fetchMessage } = setup()
      // the items point at the replied-to messages, which others posted
      messages.set('m-mine', message(OTHER))
      messages.set('m-theirs', message(USER))

      const inputs = await available({
        history: [
          sentBy(USER, stored('mine', { origin: 'reply' })),
          sentBy(OTHER, stored('theirs', { origin: 'reply' })),
        ],
      })

      expect(inputs).toMatchObject([
        {
          ref: 'H1',
          source: 'history',
          discord: { messageId: 'm-mine', attachmentId: 'mine' },
        },
      ])
      expect(fetchMessage).not.toHaveBeenCalled()
    })

    it('does not offer replied-to media of an unstamped message', async () => {
      const { available, messages } = setup()
      messages.set('m-old', message(USER))

      await expect(
        available({ history: [said(stored('old', { origin: 'reply' }))] }),
      ).resolves.toEqual([])
    })

    it('does not list in history what the message already offers', async () => {
      const { available, messages } = setup()
      messages.set('m-r1', message(USER))

      const inputs = await available({
        media: [media('r1', { origin: 'reply' })],
        history: [said(stored('r1'))],
      })

      expect(refs(inputs)).toEqual(['R1'])
    })

    it('looks up a bounded number of earlier messages', async () => {
      const { available, fetchMessage } = setup()

      await available({
        history: Array.from({ length: 40 }, (_, i) => said(stored(`x${i}`))),
      })

      expect(fetchMessage).toHaveBeenCalledTimes(20)
    })
  })

  describe('ready', () => {
    it('keeps the URL of an attachment on the current message', async () => {
      const { resolver, fetchChannel } = setup()
      const input: GenerationInput = {
        ref: 'A1',
        kind: 'image',
        source: 'attachment',
        url: media('a1').url,
      }

      await expect(resolver.ready([input])).resolves.toEqual([input])
      expect(fetchChannel).not.toHaveBeenCalled()
    })

    it.each(['reply', 'history'] as const)(
      're-reads a %s attachment for a fresh URL',
      async source => {
        const { resolver, messages, fetchChannel, fetchMessage } = setup()
        messages.set('m1', message(USER, { a1: 'https://cdn.test/fresh.png' }))

        const [ready] = await resolver.ready([
          {
            ref: 'H1',
            kind: 'image',
            source,
            url: source === 'reply' ? 'https://cdn.test/old.png' : undefined,
            discord: {
              channelId: CHANNEL,
              messageId: 'm1',
              attachmentId: 'a1',
            },
          },
        ])

        expect(ready.url).toBe('https://cdn.test/fresh.png')
        expect(fetchChannel).toHaveBeenCalledWith(CHANNEL)
        expect(fetchMessage).toHaveBeenCalledWith({
          message: 'm1',
          force: true,
        })
      },
    )

    it.each([
      ['message', 'gone'],
      ['attachment', 'm1'],
    ])('says so when the %s is gone', async (_what, messageId) => {
      const { resolver, messages } = setup()
      messages.set('m1', message(USER))

      const ready = resolver.ready([
        {
          ref: 'H1',
          kind: 'image',
          source: 'history',
          discord: { channelId: CHANNEL, messageId, attachmentId: 'a1' },
        },
      ])

      await expect(ready).rejects.toThrow(new InputError(GONE))
      await expect(ready).rejects.toBeInstanceOf(InputError)
    })

    it('does not call an attachment gone when Discord just failed', async () => {
      const { resolver, fetchMessage } = setup()
      fetchMessage.mockRejectedValueOnce(new Error('socket hang up'))

      await expect(
        resolver.ready([
          {
            ref: 'H1',
            kind: 'image',
            source: 'history',
            discord: {
              channelId: CHANNEL,
              messageId: 'm1',
              attachmentId: 'a1',
            },
          },
        ]),
      ).rejects.toThrow("couldn't re-read")
    })

    it('measures a video on a Discord host', async () => {
      const { resolver } = setup()
      const fetched = serve(mp4(7))

      const [ready] = await resolver.ready([clip()])

      expect(ready.durationSec).toBe(7)
      expect(fetched).toHaveBeenCalled()
    })

    it('measures a video in our storage through MinIO', async () => {
      const { resolver, objects, minio } = setup()
      objects.set('generations/j1/0.mp4', mp4(3))

      const [ready] = await resolver.ready([
        clip({ source: 'link', url: `${STORAGE}/generations/j1/0.mp4` }),
      ])

      expect(ready.durationSec).toBe(3)
      expect(minio.getPartialObject).toHaveBeenCalled()
      expect(global.fetch).not.toHaveBeenCalled()
    })

    it.each([
      ['another host', clip({ url: 'https://example.com/clip.mp4' })],
      ['a pasted link', clip({ source: 'link', url: 'https://a.test/c.mp4' })],
      ['a pasted Discord link', clip({ source: 'link' })],
      [
        'a look-alike host',
        clip({ url: 'https://cdn.discordapp.com.a.test/' }),
      ],
    ])('makes no request for %s', async (_what, input) => {
      const { resolver, minio } = setup()

      await expect(resolver.ready([input])).resolves.toEqual([input])
      expect(global.fetch).not.toHaveBeenCalled()
      expect(minio.statObject).not.toHaveBeenCalled()
      expect(minio.getPartialObject).not.toHaveBeenCalled()
    })

    it.each([
      ['the read fails', undefined],
      ['the file is not an MP4', Buffer.from('not a video at all')],
    ])('leaves the length unset when %s', async (_what, file) => {
      const { resolver } = setup()
      if (file) serve(file)

      await expect(resolver.ready([clip()])).resolves.toEqual([clip()])
    })

    const result: GenerationInput = {
      ref: 'P1',
      kind: 'image',
      source: 'result',
      url: `${STORAGE}/generations/j1/0.png`,
    }

    it('keeps a result that is still in storage', async () => {
      const { resolver, objects, minio } = setup()
      objects.set('generations/j1/0.png', Buffer.from('png'))

      await expect(resolver.ready([result])).resolves.toEqual([result])
      expect(minio.statObject).toHaveBeenCalledWith('generations', 'j1/0.png')
    })

    it('refuses a result whose object is gone', async () => {
      const { resolver } = setup()

      const ready = resolver.ready([result])

      await expect(ready).rejects.toBeInstanceOf(InputError)
      await expect(ready).rejects.toThrow('30 days')
    })

    it('does not call a result gone when storage just failed', async () => {
      const { resolver, minio } = setup()
      minio.statObject.mockRejectedValueOnce(new Error('ECONNREFUSED'))

      await expect(resolver.ready([result])).rejects.toThrow("couldn't check")
    })
  })
})
