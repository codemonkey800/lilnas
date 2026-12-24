import { AIMessage } from '@langchain/core/messages'
import { DiscordAPIError } from 'discord.js'
import { existsSync } from 'fs'
import { nanoid } from 'nanoid'

import {
  GenerationDeliveryService,
  MAX_DELIVERY_ATTEMPTS,
  MAX_OUTPUT_BYTES,
} from 'src/generation/delivery/generation-delivery.service'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import { MuapiResult } from 'src/generation/muapi/muapi.schemas'
import type { Notice } from 'src/generation/voice/generation-voice.service'

jest.mock('discord.js', () => ({
  Client: class Client {},
  DiscordAPIError: class DiscordAPIError extends Error {
    code: number

    constructor(code: number) {
      super('Discord API Error')
      this.code = code
    }
  },
}))

jest.mock('nanoid', () => ({ nanoid: jest.fn() }))

/** The mocked class takes just the code; the real one takes six arguments. */
const apiError = (code: number) =>
  new (DiscordAPIError as unknown as new (code: number) => Error)(code)

const TEMP_ROOT = '/tmp/tdr-generations'

const makeJob = (over: Partial<GenerationJob> = {}): GenerationJob => ({
  id: 'gen_a',
  userId: 'u1',
  userName: 'alice',
  guildId: 'g1',
  channelId: 'c1',
  requestMessageId: 'req1',
  status: 'delivering',
  taskType: 'text-to-image',
  model: 'z-image-turbo',
  endpoint: '/api/v1/z-image-turbo',
  body: null,
  inputs: [],
  promptSummary: 'a red fox',
  estimatedCostUsd: 0.007,
  costNote: null,
  muapiRequestId: 'm1',
  outputs: [],
  error: null,
  deliveryMessageId: null,
  chainId: null,
  stepIndex: 0,
  nextPollAt: null,
  pollCount: 0,
  deliveryAttempts: 0,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  submittedAt: null,
  completedAt: null,
  ...over,
})

const completed = (...outputs: string[]): MuapiResult => ({
  id: 'm1',
  status: 'completed',
  outputs,
  error: null,
  raw: {},
})

const failedResult = (error: string | null, status = 'failed'): MuapiResult =>
  ({ id: 'm1', status, outputs: [], error, raw: {} }) as MuapiResult

/** In-memory stand-in for the jobs repository that keeps one row. */
function fakeRepo(job: GenerationJob) {
  let row = job
  return {
    get row() {
      return row
    },
    findById: jest.fn(async () => row),
    update: jest.fn(async (_id: string, patch: Partial<GenerationJob>) => {
      row = { ...row, ...patch }
      return row
    }),
    transition: jest.fn(
      async (_id: string, from: string | string[], patch: object) => {
        const allowed = Array.isArray(from) ? from : [from]
        if (!allowed.includes(row.status)) return null
        row = { ...row, ...patch } as GenerationJob
        return row
      },
    ),
  }
}

const png = () =>
  new Response(Buffer.from('png-bytes'), {
    headers: { 'content-type': 'image/png' },
  })

describe('GenerationDeliveryService', () => {
  let channel: { isSendable: () => boolean; send: jest.Mock }
  let client: { channels: { fetch: jest.Mock } }
  let minio: { fPutObject: jest.Mock; fGetObject: jest.Mock }
  let orchestration: { appendToThread: jest.Mock; whenIdle: jest.Mock }
  let voice: { voice: jest.Mock }
  let fetchMock: jest.Mock
  const realFetch = global.fetch

  beforeEach(() => {
    process.env.MINIO_PUBLIC_URL = 'https://storage.test/'
    delete process.env.GENERATION_BUCKET
    ;(nanoid as jest.Mock).mockReturnValue('KEY21')

    channel = {
      isSendable: () => true,
      send: jest.fn().mockResolvedValue({ id: 'msg1' }),
    }
    client = { channels: { fetch: jest.fn().mockResolvedValue(channel) } }
    minio = {
      fPutObject: jest.fn().mockResolvedValue({}),
      fGetObject: jest.fn().mockResolvedValue(undefined),
    }
    orchestration = {
      appendToThread: jest.fn().mockResolvedValue(undefined),
      whenIdle: jest.fn().mockResolvedValue(undefined),
    }
    // Voicing falls back: every notice comes back as its fixed text and tail.
    voice = {
      voice: jest.fn(async (_channelId: string, notice: Notice) => {
        const text = notice.tail
          ? `${notice.text}\n${notice.tail}`
          : notice.text
        return { thread: text, discord: text }
      }),
    }
    fetchMock = jest.fn().mockImplementation(async () => png())
    global.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    global.fetch = realFetch
  })

  const build = (repo: ReturnType<typeof fakeRepo>) =>
    new GenerationDeliveryService(
      repo as unknown as GenerationJobsRepository,
      client as never,
      orchestration as never,
      voice as never,
      minio as never,
      // only chain steps use it, and none of these jobs is one
      {} as never,
    )

  const run = async (
    job: GenerationJob,
    result: MuapiResult,
  ): Promise<ReturnType<typeof fakeRepo>> => {
    const repo = fakeRepo(job)
    await build(repo).deliver(job, result)
    return repo
  }

  describe('a completed image', () => {
    it('copies, posts, writes the thread and completes', async () => {
      const repo = await run(
        makeJob({ id: 'gen_img' }),
        completed('https://cdn.muapi.test/out/fox.png'),
      )

      expect(minio.fPutObject).toHaveBeenCalledTimes(1)
      const [bucket, key, path, meta] = minio.fPutObject.mock.calls[0]
      expect(bucket).toBe('generations')
      expect(key).toBe('KEY21/gen_img-0.png')
      expect(path).toBe(`${TEMP_ROOT}/gen_img/gen_img-0.png`)
      expect(meta).toEqual({ 'Content-Type': 'image/png' })
      expect(nanoid).toHaveBeenCalledWith(21)

      expect(repo.row.outputs).toEqual([
        {
          sourceUrl: 'https://cdn.muapi.test/out/fox.png',
          bucket: 'generations',
          key: 'KEY21/gen_img-0.png',
          publicUrl: 'https://storage.test/generations/KEY21/gen_img-0.png',
          contentType: 'image/png',
          sizeBytes: 9,
          kind: 'image',
        },
      ])

      expect(channel.send).toHaveBeenCalledTimes(1)
      expect(channel.send).toHaveBeenCalledWith({
        content: "<@u1> here's your image (z-image-turbo, $0.007)",
        files: [
          {
            attachment: `${TEMP_ROOT}/gen_img/gen_img-0.png`,
            name: 'gen_img-0.png',
          },
        ],
        reply: { messageReference: 'req1', failIfNotExists: false },
        allowedMentions: { users: ['u1'] },
      })
      expect(repo.row.deliveryMessageId).toBe('msg1')
      expect(repo.row.status).toBe('completed')
      expect(repo.row.completedAt).toBeInstanceOf(Date)
      expect(repo.transition).toHaveBeenCalledWith(
        'gen_img',
        'delivering',
        expect.objectContaining({ status: 'completed' }),
      )
    })

    it('uses GENERATION_BUCKET when set', async () => {
      process.env.GENERATION_BUCKET = 'other'
      const repo = await run(
        makeJob({ id: 'gen_bkt' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(minio.fPutObject.mock.calls[0][0]).toBe('other')
      expect(repo.row.outputs[0].publicUrl).toBe(
        'https://storage.test/other/KEY21/gen_bkt-0.png',
      )
      delete process.env.GENERATION_BUCKET
    })

    it('falls back to the extension for the content type and to the type for the extension', async () => {
      fetchMock.mockImplementation(
        async () =>
          new Response(Buffer.from('v'), {
            headers: { 'content-type': 'application/octet-stream' },
          }),
      )
      const repo = await run(
        makeJob({ id: 'gen_vid', taskType: 'text-to-video' }),
        completed('https://cdn.muapi.test/clip.mp4?sig=1'),
      )
      expect(repo.row.outputs[0]).toMatchObject({
        key: 'KEY21/gen_vid-0.mp4',
        contentType: 'video/mp4',
        kind: 'video',
      })

      fetchMock.mockImplementation(
        async () =>
          new Response(Buffer.from('i'), {
            headers: { 'content-type': 'image/webp' },
          }),
      )
      const second = await run(
        makeJob({ id: 'gen_ext' }),
        completed('https://cdn.muapi.test/download/12345'),
      )
      expect(second.row.outputs[0].key).toBe('KEY21/gen_ext-0.webp')
    })

    it('omits the cost when the job has none', async () => {
      await run(
        makeJob({ id: 'gen_nc', estimatedCostUsd: null }),
        completed('https://cdn.muapi.test/a.png'),
      )
      expect(channel.send.mock.calls[0][0].content).toBe(
        "<@u1> here's your image (z-image-turbo)",
      )
    })

    it('does not reply to anything when there is no request message', async () => {
      await run(
        makeJob({ id: 'gen_nr', requestMessageId: null }),
        completed('https://cdn.muapi.test/a.png'),
      )
      expect(channel.send.mock.calls[0][0]).not.toHaveProperty('reply')
    })

    it('writes one AIMessage to the thread with the job id', async () => {
      await run(
        makeJob({ id: 'gen_th' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(orchestration.appendToThread).toHaveBeenCalledTimes(1)
      const arg = orchestration.appendToThread.mock.calls[0][0]
      expect(arg.channelId).toBe('c1')
      expect(arg.messages).toHaveLength(1)
      const message = arg.messages[0] as AIMessage
      expect(message).toBeInstanceOf(AIMessage)
      expect(message.content).toBe(
        "<@u1> here's your image (z-image-turbo, $0.007)\nGenerated an image with z-image-turbo (job gen_th). Prompt: a red fox. Link: https://storage.test/generations/KEY21/gen_th-0.png",
      )
      expect(message.additional_kwargs).toEqual({
        generation: { jobId: 'gen_th' },
      })
    })

    it('still completes when the thread write fails', async () => {
      orchestration.appendToThread.mockRejectedValue(new Error('graph down'))
      const repo = await run(
        makeJob({ id: 'gen_tf' }),
        completed('https://cdn.muapi.test/a.png'),
      )
      expect(repo.row.status).toBe('completed')
    })
  })

  describe('two outputs', () => {
    it('copies both, attaches both and links both in the thread', async () => {
      ;(nanoid as jest.Mock)
        .mockReturnValueOnce('AAA')
        .mockReturnValueOnce('BBB')
      const repo = await run(
        makeJob({ id: 'gen_two' }),
        completed(
          'https://cdn.muapi.test/1.png',
          'https://cdn.muapi.test/2.png',
        ),
      )

      expect(minio.fPutObject.mock.calls.map(call => call[1])).toEqual([
        'AAA/gen_two-0.png',
        'BBB/gen_two-1.png',
      ])
      expect(repo.row.outputs.map(o => o.key)).toEqual([
        'AAA/gen_two-0.png',
        'BBB/gen_two-1.png',
      ])
      expect(channel.send).toHaveBeenCalledTimes(1)
      const sent = channel.send.mock.calls[0][0]
      expect(sent.content).toBe(
        '<@u1> here are your 2 images (z-image-turbo, $0.007)',
      )
      expect(sent.files.map((f: { name: string }) => f.name)).toEqual([
        'gen_two-0.png',
        'gen_two-1.png',
      ])
      const message = orchestration.appendToThread.mock.calls[0][0]
        .messages[0] as AIMessage
      expect(message.content).toContain(
        'https://storage.test/generations/AAA/gen_two-0.png https://storage.test/generations/BBB/gen_two-1.png',
      )
    })
  })

  describe('Discord rejects the files as too large', () => {
    it('sends the same line with the public links instead', async () => {
      channel.send
        .mockRejectedValueOnce(apiError(40005))
        .mockResolvedValueOnce({ id: 'msg2' })
      const repo = await run(
        makeJob({ id: 'gen_big' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(channel.send).toHaveBeenCalledTimes(2)
      const retry = channel.send.mock.calls[1][0]
      expect(retry.files).toBeUndefined()
      expect(retry.content).toBe(
        "<@u1> here's your image (z-image-turbo, $0.007)\nhttps://storage.test/generations/KEY21/gen_big-0.png",
      )
      expect(retry.reply).toEqual({
        messageReference: 'req1',
        failIfNotExists: false,
      })
      expect(repo.row.deliveryMessageId).toBe('msg2')
      expect(repo.row.status).toBe('completed')
    })

    it('does not treat other Discord errors that way', async () => {
      channel.send.mockRejectedValue(apiError(50013))
      const repo = fakeRepo(makeJob({ id: 'gen_oth' }))

      await expect(
        build(repo).deliver(
          repo.row,
          completed('https://cdn.muapi.test/a.png'),
        ),
      ).rejects.toBeInstanceOf(DiscordAPIError)
      expect(channel.send).toHaveBeenCalledTimes(1)
    })
  })

  describe('resuming after a crash', () => {
    const copied = (id: string) => ({
      sourceUrl: 'https://cdn.muapi.test/a.png',
      bucket: 'generations',
      key: `OLD/${id}-0.png`,
      publicUrl: `https://storage.test/generations/OLD/${id}-0.png`,
      contentType: 'image/png',
      sizeBytes: 9,
      kind: 'image' as const,
    })

    it('between copy and send: skips the copy, fetches the file back and sends once', async () => {
      const job = makeJob({ id: 'gen_r1', outputs: [copied('gen_r1')] })
      const repo = await run(job, completed('https://cdn.muapi.test/a.png'))

      expect(fetchMock).not.toHaveBeenCalled()
      expect(minio.fPutObject).not.toHaveBeenCalled()
      expect(minio.fGetObject).toHaveBeenCalledWith(
        'generations',
        'OLD/gen_r1-0.png',
        `${TEMP_ROOT}/gen_r1/gen_r1-0.png`,
      )
      expect(channel.send).toHaveBeenCalledTimes(1)
      expect(channel.send.mock.calls[0][0].files).toEqual([
        {
          attachment: `${TEMP_ROOT}/gen_r1/gen_r1-0.png`,
          name: 'gen_r1-0.png',
        },
      ])
      expect(repo.row.status).toBe('completed')
    })

    it('copies only the outputs not yet on the row', async () => {
      const job = makeJob({ id: 'gen_r2', outputs: [copied('gen_r2')] })
      const repo = await run(
        job,
        completed(
          'https://cdn.muapi.test/a.png',
          'https://cdn.muapi.test/b.png',
        ),
      )

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0].toString()).toBe(
        'https://cdn.muapi.test/b.png',
      )
      expect(minio.fPutObject).toHaveBeenCalledTimes(1)
      expect(repo.row.outputs.map(o => o.sourceUrl)).toEqual([
        'https://cdn.muapi.test/a.png',
        'https://cdn.muapi.test/b.png',
      ])
    })

    it('between send and complete: no second copy and no second message', async () => {
      const job = makeJob({
        id: 'gen_r3',
        outputs: [copied('gen_r3')],
        deliveryMessageId: 'msg-old',
      })
      const repo = await run(job, completed('https://cdn.muapi.test/a.png'))

      expect(fetchMock).not.toHaveBeenCalled()
      expect(minio.fPutObject).not.toHaveBeenCalled()
      expect(channel.send).not.toHaveBeenCalled()
      expect(repo.row.deliveryMessageId).toBe('msg-old')
      expect(repo.row.status).toBe('completed')
    })

    it('a retry after a failed send reuses what was copied', async () => {
      channel.send.mockRejectedValueOnce(new Error('discord down'))
      const repo = fakeRepo(makeJob({ id: 'gen_r4' }))
      const service = build(repo)
      const result = completed('https://cdn.muapi.test/a.png')

      await expect(service.deliver(repo.row, result)).rejects.toThrow(
        'discord down',
      )
      expect(repo.row.status).toBe('delivering')
      expect(repo.row.outputs).toHaveLength(1)

      await service.deliver(repo.row, result)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(minio.fPutObject).toHaveBeenCalledTimes(1)
      expect(minio.fGetObject).toHaveBeenCalledTimes(1)
      expect(channel.send).toHaveBeenCalledTimes(2)
      expect(repo.row.status).toBe('completed')
    })
  })

  describe('a failed or cancelled result', () => {
    it('tells the user, adds the charge note and fails the row', async () => {
      const repo = await run(
        makeJob({ id: 'gen_f1' }),
        failedResult('the model crashed'),
      )

      expect(minio.fPutObject).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(channel.send).toHaveBeenCalledTimes(1)
      const sent = channel.send.mock.calls[0][0]
      expect(sent.content).toBe(
        "<@u1> that one failed. you weren't charged.\nthe error was: the model crashed",
      )
      expect(sent.files).toBeUndefined()
      expect(repo.row.status).toBe('failed')
      expect(repo.row.error).toBe('the model crashed')

      const message = orchestration.appendToThread.mock.calls[0][0]
        .messages[0] as AIMessage
      expect(message.content).toBe(sent.content)
      expect(message.additional_kwargs).toEqual({
        generation: { jobId: 'gen_f1' },
      })
    })

    it('replies to the request message', async () => {
      await run(makeJob({ id: 'gen_f0' }), failedResult('the model crashed'))

      expect(channel.send.mock.calls[0][0].reply).toEqual({
        messageReference: 'req1',
        failIfNotExists: false,
      })
    })

    it('sends a plain message when the job has no request message', async () => {
      await run(
        makeJob({ id: 'gen_f0n', requestMessageId: null }),
        failedResult('the model crashed'),
      )

      expect(channel.send.mock.calls[0][0]).not.toHaveProperty('reply')
    })

    it.each([
      'Failed to download input image',
      'could not fetch the file',
      'invalid url',
      'host unreachable',
      'got HTTP 403',
      'got 404 from server',
    ])('adds the attach hint when the error says "%s"', async error => {
      await run(makeJob({ id: 'gen_f2' }), failedResult(error))
      expect(channel.send.mock.calls[0][0].content).toContain(
        'try attaching the file instead of linking it',
      )
    })

    it('leaves the hint out for unrelated errors', async () => {
      await run(makeJob({ id: 'gen_f3' }), failedResult('out of memory'))
      expect(channel.send.mock.calls[0][0].content).not.toContain('attaching')
    })

    it('cuts MuAPI text at 1000 characters and treats cancelled alike', async () => {
      const repo = await run(
        makeJob({ id: 'gen_f4' }),
        failedResult('x'.repeat(1500), 'cancelled'),
      )
      const content: string = channel.send.mock.calls[0][0].content
      expect(content).toContain('x'.repeat(997) + '...')
      expect(content).not.toContain('x'.repeat(998))
      expect(repo.row.status).toBe('failed')
      expect(repo.row.error).toHaveLength(1000)
    })

    it('says so when MuAPI gave no error text', async () => {
      await run(makeJob({ id: 'gen_f5' }), failedResult(null))
      expect(channel.send.mock.calls[0][0].content).toContain(
        'MuAPI did not say why',
      )
    })
  })

  describe('outputs that cannot be copied', () => {
    it('fails the job for an output over the size limit and tells the user', async () => {
      fetchMock.mockImplementation(
        async () =>
          new Response(Buffer.from('x'), {
            headers: {
              'content-type': 'video/mp4',
              'content-length': String(MAX_OUTPUT_BYTES + 1),
            },
          }),
      )
      const repo = await run(
        makeJob({ id: 'gen_o1', taskType: 'text-to-video' }),
        completed('https://cdn.muapi.test/huge.mp4'),
      )

      expect(minio.fPutObject).not.toHaveBeenCalled()
      expect(repo.row.status).toBe('failed')
      expect(repo.row.error).toContain('500 MB')
      expect(channel.send.mock.calls[0][0].content).toContain(
        "couldn't deliver it",
      )
      expect(existsSync(`${TEMP_ROOT}/gen_o1`)).toBe(false)
    })

    it('fails the job for a non-https output without fetching it', async () => {
      const repo = await run(
        makeJob({ id: 'gen_o2' }),
        completed('http://cdn.muapi.test/a.png'),
      )

      expect(fetchMock).not.toHaveBeenCalled()
      expect(repo.row.status).toBe('failed')
      expect(repo.row.error).toContain('not https')
    })

    it('refuses a redirect that leaves https', async () => {
      fetchMock.mockImplementation(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://evil.test/a.png' },
          }),
      )
      const repo = await run(
        makeJob({ id: 'gen_o3' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(repo.row.status).toBe('failed')
      expect(minio.fPutObject).not.toHaveBeenCalled()
    })

    it('follows an https redirect', async () => {
      fetchMock
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: '/real/a.png' },
          }),
        )
        .mockResolvedValueOnce(png())
      const repo = await run(
        makeJob({ id: 'gen_o4' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(fetchMock.mock.calls[1][0].toString()).toBe(
        'https://cdn.muapi.test/real/a.png',
      )
      expect(repo.row.status).toBe('completed')
    })

    it('fails a completed result with no outputs', async () => {
      const repo = await run(makeJob({ id: 'gen_o5' }), completed())
      expect(repo.row.status).toBe('failed')
    })
  })

  describe('a channel that is gone', () => {
    it('fails the job without retrying when the channel is missing', async () => {
      client.channels.fetch.mockResolvedValue(null)
      const repo = await run(
        makeJob({ id: 'gen_g1' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(repo.row.status).toBe('failed')
      expect(repo.row.deliveryAttempts).toBe(0)
      expect(channel.send).not.toHaveBeenCalled()
      expect(client.channels.fetch).toHaveBeenCalledTimes(1)
    })

    it('fails the job when the channel cannot be sent to', async () => {
      channel.isSendable = () => false
      const repo = await run(makeJob({ id: 'gen_g2' }), failedResult('boom'))
      expect(repo.row.status).toBe('failed')
      expect(channel.send).not.toHaveBeenCalled()
    })

    it('fails the job when Discord says the channel is unknown', async () => {
      client.channels.fetch.mockRejectedValue(apiError(10003))
      const repo = await run(
        makeJob({ id: 'gen_g3' }),
        completed('https://cdn.muapi.test/a.png'),
      )
      expect(repo.row.status).toBe('failed')
    })
  })

  describe('retrying delivery', () => {
    it('counts each failed attempt, keeps the row delivering and throws', async () => {
      minio.fPutObject.mockRejectedValue(new Error('s3 down'))
      const repo = fakeRepo(makeJob({ id: 'gen_t1' }))
      const service = build(repo)
      const result = completed('https://cdn.muapi.test/a.png')

      for (let attempt = 1; attempt < MAX_DELIVERY_ATTEMPTS; attempt++) {
        await expect(service.deliver(repo.row, result)).rejects.toThrow(
          's3 down',
        )
        expect(repo.row.deliveryAttempts).toBe(attempt)
        expect(repo.row.status).toBe('delivering')
      }
      expect(channel.send).not.toHaveBeenCalled()
    })

    it('fails the job at the limit and tries once to tell the user', async () => {
      minio.fPutObject.mockRejectedValue(new Error('s3 down'))
      const repo = fakeRepo(
        makeJob({
          id: 'gen_t2',
          deliveryAttempts: MAX_DELIVERY_ATTEMPTS - 1,
        }),
      )

      await expect(
        build(repo).deliver(
          repo.row,
          completed('https://cdn.muapi.test/a.png'),
        ),
      ).resolves.toBeUndefined()

      expect(repo.row.status).toBe('failed')
      expect(repo.row.error).toContain(`${MAX_DELIVERY_ATTEMPTS} attempts`)
      expect(repo.row.error).toContain('s3 down')
      expect(channel.send).toHaveBeenCalledTimes(1)
      expect(channel.send.mock.calls[0][0].content).toContain(
        "couldn't deliver it",
      )
    })

    it('still fails the job when the user cannot be told', async () => {
      minio.fPutObject.mockRejectedValue(new Error('s3 down'))
      channel.send.mockRejectedValue(new Error('discord down'))
      const repo = fakeRepo(
        makeJob({
          id: 'gen_t3',
          deliveryAttempts: MAX_DELIVERY_ATTEMPTS - 1,
        }),
      )

      await build(repo).deliver(
        repo.row,
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(repo.row.status).toBe('failed')
      expect(channel.send).toHaveBeenCalledTimes(1)
    })

    it('counts a failed send of a failed-result message too', async () => {
      channel.send.mockRejectedValue(new Error('discord down'))
      const repo = fakeRepo(makeJob({ id: 'gen_t4' }))

      await expect(
        build(repo).deliver(repo.row, failedResult('boom')),
      ).rejects.toThrow('discord down')
      expect(repo.row.deliveryAttempts).toBe(1)
      expect(repo.row.status).toBe('delivering')
    })
  })

  describe('temp files', () => {
    it('removes the job directory after a delivery', async () => {
      await run(
        makeJob({ id: 'gen_c1' }),
        completed('https://cdn.muapi.test/a.png'),
      )
      expect(existsSync(`${TEMP_ROOT}/gen_c1`)).toBe(false)
    })

    it('removes it when the upload fails', async () => {
      minio.fPutObject.mockRejectedValue(new Error('s3 down'))
      const repo = fakeRepo(makeJob({ id: 'gen_c2' }))
      await expect(
        build(repo).deliver(
          repo.row,
          completed('https://cdn.muapi.test/a.png'),
        ),
      ).rejects.toThrow()
      expect(existsSync(`${TEMP_ROOT}/gen_c2`)).toBe(false)
    })

    it('has written the file there while uploading', async () => {
      let existedDuringUpload = false
      minio.fPutObject.mockImplementation(async (_b, _k, path: string) => {
        existedDuringUpload = existsSync(path)
      })
      await run(
        makeJob({ id: 'gen_c3' }),
        completed('https://cdn.muapi.test/a.png'),
      )
      expect(existedDuringUpload).toBe(true)
    })
  })

  describe('notify', () => {
    const notice: Notice = {
      operation: 'generation.timeout',
      text: 'heads up',
      require: ['heads up'],
    }

    it('sends the text as a reply and appends it without a follow-up', async () => {
      const repo = fakeRepo(makeJob({ id: 'gen_n1' }))
      await build(repo).notify(repo.row, notice)

      expect(channel.send).toHaveBeenCalledWith({
        content: '<@u1> heads up',
        reply: { messageReference: 'req1', failIfNotExists: false },
        allowedMentions: { users: ['u1'] },
      })
      const arg = orchestration.appendToThread.mock.calls[0][0]
      expect(arg.channelId).toBe('c1')
      expect(arg.followUp).toBeUndefined()
      expect(arg.messages[0].content).toBe('<@u1> heads up')
      expect(arg.messages[0].additional_kwargs).toEqual({
        generation: { jobId: 'gen_n1' },
      })
    })

    it('voices the notice for the job channel and posts the voiced text', async () => {
      voice.voice.mockResolvedValueOnce({
        thread: 'ugh, so sorry :sob:\nthe error was: boom',
        discord: 'ugh, so sorry <:sob:1>\nthe error was: boom',
      })
      const repo = fakeRepo(makeJob({ id: 'gen_nv' }))
      await build(repo).notify(repo.row, {
        ...notice,
        tail: 'the error was: boom',
      })

      expect(voice.voice).toHaveBeenCalledWith('c1', {
        ...notice,
        tail: 'the error was: boom',
      })
      expect(channel.send.mock.calls[0][0].content).toBe(
        '<@u1> ugh, so sorry <:sob:1>\nthe error was: boom',
      )
      expect(
        orchestration.appendToThread.mock.calls[0][0].messages[0].content,
      ).toBe('<@u1> ugh, so sorry :sob:\nthe error was: boom')
    })

    it('sends a plain message when the job has no request message', async () => {
      const repo = fakeRepo(makeJob({ id: 'gen_n0', requestMessageId: null }))
      await build(repo).notify(repo.row, notice)

      expect(channel.send.mock.calls[0][0]).not.toHaveProperty('reply')
    })

    it('passes the follow-up with the job user', async () => {
      const repo = fakeRepo(makeJob({ id: 'gen_n2', requestMessageId: null }))
      await build(repo).notify(
        repo.row,
        { ...notice, text: 'continue?' },
        { skill: 'generation', data: { jobId: 'gen_n2' } },
      )

      expect(channel.send.mock.calls[0][0]).not.toHaveProperty('reply')
      expect(orchestration.appendToThread.mock.calls[0][0].followUp).toEqual({
        userId: 'u1',
        skill: 'generation',
        data: { jobId: 'gen_n2' },
      })
    })

    it('does not fail when the thread write fails', async () => {
      orchestration.appendToThread.mockRejectedValue(new Error('graph down'))
      const repo = fakeRepo(makeJob({ id: 'gen_n3' }))
      await expect(
        build(repo).notify(repo.row, notice),
      ).resolves.toBeUndefined()
    })
  })

  describe('waiting for the turn in flight', () => {
    /** A `whenIdle` the test settles by hand. */
    const holdIdle = () => {
      let release!: () => void
      orchestration.whenIdle.mockReturnValueOnce(
        new Promise<void>(resolve => {
          release = resolve
        }),
      )
      return release
    }
    const tick = () => new Promise(resolve => setTimeout(resolve, 10))
    /** The copy before it reads and writes files, so no fixed wait is enough. */
    const idleAsked = async () => {
      while (orchestration.whenIdle.mock.calls.length === 0) await tick()
    }

    it('copies the outputs but does not voice or post until the channel is idle', async () => {
      const release = holdIdle()
      const job = makeJob({ id: 'gen_w1' })
      const repo = fakeRepo(job)
      const delivery = build(repo).deliver(
        job,
        completed('https://cdn.muapi.test/a.png'),
      )
      await idleAsked()

      expect(orchestration.whenIdle).toHaveBeenCalledWith('c1')
      expect(minio.fPutObject).toHaveBeenCalledTimes(1)
      expect(voice.voice).not.toHaveBeenCalled()
      expect(channel.send).not.toHaveBeenCalled()

      release()
      await delivery

      const order = [
        voice.voice.mock.invocationCallOrder[0],
        channel.send.mock.invocationCallOrder[0],
        orchestration.appendToThread.mock.invocationCallOrder[0],
      ]
      expect(order).toEqual([...order].sort((a, b) => a - b))
      expect(repo.row.status).toBe('completed')
    })

    it('does not wait for a row that was already posted', async () => {
      const job = makeJob({ id: 'gen_w2', deliveryMessageId: 'msg0' })
      await build(fakeRepo(job)).deliver(
        job,
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(channel.send).not.toHaveBeenCalled()
      expect(voice.voice).not.toHaveBeenCalled()
    })

    it('notify voices and posts only once the channel is idle', async () => {
      const release = holdIdle()
      const repo = fakeRepo(makeJob({ id: 'gen_w3' }))
      const notice: Notice = {
        operation: 'generation.timeout',
        text: 'heads up',
        require: ['heads up'],
      }
      const sent = build(repo).notify(repo.row, notice)
      await tick()

      expect(orchestration.whenIdle).toHaveBeenCalledWith('c1')
      expect(voice.voice).not.toHaveBeenCalled()
      expect(channel.send).not.toHaveBeenCalled()

      release()
      await sent

      const order = [
        voice.voice.mock.invocationCallOrder[0],
        channel.send.mock.invocationCallOrder[0],
        orchestration.appendToThread.mock.invocationCallOrder[0],
      ]
      expect(order).toEqual([...order].sort((a, b) => a - b))
    })
  })

  describe('voiced posts', () => {
    const voiced = (thread: string, discord = thread) =>
      voice.voice.mockResolvedValueOnce({ thread, discord })

    it('posts the voiced result with the mention in front and the files', async () => {
      voiced(
        'ooh, a fox :fox: z-image-turbo, $0.007',
        'ooh, a fox <:fox:1> z-image-turbo, $0.007',
      )
      await run(
        makeJob({ id: 'gen_v1' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(voice.voice).toHaveBeenCalledTimes(1)
      const [channelId, notice] = voice.voice.mock.calls[0]
      expect(channelId).toBe('c1')
      expect(notice).toMatchObject({
        operation: 'generation.result',
        text: "here's your image (z-image-turbo, $0.007)",
        require: ['z-image-turbo', '$0.007'],
      })
      expect(notice.context).toContain('<user_text>a red fox</user_text>')

      const sent = channel.send.mock.calls[0][0]
      expect(sent.content).toBe(
        '<@u1> ooh, a fox <:fox:1> z-image-turbo, $0.007',
      )
      expect(sent.files).toHaveLength(1)
      expect(sent.reply).toEqual({
        messageReference: 'req1',
        failIfNotExists: false,
      })
    })

    it('requires only the model when the job has no estimate', async () => {
      await run(
        makeJob({ id: 'gen_v2', estimatedCostUsd: null }),
        completed('https://cdn.muapi.test/a.png'),
      )
      expect(voice.voice.mock.calls[0][1].require).toEqual(['z-image-turbo'])
    })

    it('the thread note holds the voiced line, then the factual record', async () => {
      voiced(
        'nice one :fox: z-image-turbo, $0.007',
        'nice one <:fox:1> z-image-turbo, $0.007',
      )
      await run(
        makeJob({ id: 'gen_v3' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      const message = orchestration.appendToThread.mock.calls[0][0]
        .messages[0] as AIMessage
      expect(message.content).toBe(
        '<@u1> nice one :fox: z-image-turbo, $0.007\nGenerated an image with z-image-turbo (job gen_v3). Prompt: a red fox. Link: https://storage.test/generations/KEY21/gen_v3-0.png',
      )
      expect(message.additional_kwargs).toEqual({
        generation: { jobId: 'gen_v3' },
      })
    })

    it('appends the links to the voiced line when the files are too large', async () => {
      voiced('big one z-image-turbo, $0.007')
      channel.send
        .mockRejectedValueOnce(apiError(40005))
        .mockResolvedValueOnce({ id: 'msg2' })
      await run(
        makeJob({ id: 'gen_v4' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      const retry = channel.send.mock.calls[1][0]
      expect(retry.files).toBeUndefined()
      expect(retry.content).toBe(
        '<@u1> big one z-image-turbo, $0.007\nhttps://storage.test/generations/KEY21/gen_v4-0.png',
      )
      expect(retry.reply).toEqual({
        messageReference: 'req1',
        failIfNotExists: false,
      })
      expect(voice.voice).toHaveBeenCalledTimes(1)
    })

    it('posts the fixed result line when voicing falls back', async () => {
      await run(
        makeJob({ id: 'gen_v5' }),
        completed('https://cdn.muapi.test/a.png'),
      )
      expect(channel.send.mock.calls[0][0].content).toBe(
        "<@u1> here's your image (z-image-turbo, $0.007)",
      )
    })

    it('does not voice a result again when its message was already sent', async () => {
      const repo = await run(
        makeJob({ id: 'gen_v6', deliveryMessageId: 'msg-old' }),
        completed('https://cdn.muapi.test/a.png'),
      )

      expect(voice.voice).not.toHaveBeenCalled()
      expect(channel.send).not.toHaveBeenCalled()
      const message = orchestration.appendToThread.mock.calls[0][0]
        .messages[0] as AIMessage
      expect(message.content).toBe(
        "<@u1> here's your image (z-image-turbo, $0.007)\nGenerated an image with z-image-turbo (job gen_v6). Prompt: a red fox. Link: https://storage.test/generations/KEY21/gen_v6-0.png",
      )
      expect(repo.row.status).toBe('completed')
    })

    it('voices a failure, keeping the charge wording and the error as the tail', async () => {
      voiced(
        "aw no, that one broke :sob: you weren't charged.\nthe error was: the model crashed",
        "aw no, that one broke <:sob:1> you weren't charged.\nthe error was: the model crashed",
      )
      const repo = await run(
        makeJob({ id: 'gen_v7' }),
        failedResult('the model crashed'),
      )

      expect(voice.voice.mock.calls[0][1]).toMatchObject({
        operation: 'generation.failure',
        require: ["weren't charged"],
        tail: 'the error was: the model crashed',
      })
      const sent = channel.send.mock.calls[0][0]
      expect(sent.content).toBe(
        "<@u1> aw no, that one broke <:sob:1> you weren't charged.\nthe error was: the model crashed",
      )
      expect(sent.reply).toEqual({
        messageReference: 'req1',
        failIfNotExists: false,
      })
      expect(
        orchestration.appendToThread.mock.calls[0][0].messages[0].content,
      ).toBe(
        "<@u1> aw no, that one broke :sob: you weren't charged.\nthe error was: the model crashed",
      )
      expect(repo.row.status).toBe('failed')
    })

    it('requires the attach hint when the error is about fetching an input', async () => {
      await run(
        makeJob({ id: 'gen_v8' }),
        failedResult('Failed to download input image'),
      )
      const notice = voice.voice.mock.calls[0][1]
      expect(notice.text).toContain(
        'try attaching the file instead of linking it',
      )
      expect(notice.require).toEqual(["weren't charged", /attach/i])
    })

    it('says a cancelled job was cancelled', async () => {
      await run(makeJob({ id: 'gen_v9' }), failedResult('stopped', 'cancelled'))
      expect(voice.voice.mock.calls[0][1].text).toBe(
        "that one was cancelled. you weren't charged.",
      )
    })

    it('voices an undeliverable job with the reason as the tail', async () => {
      voiced(
        "ugh, it got made but i can't post it.\nthe error was: the result link is not https",
      )
      const repo = await run(
        makeJob({ id: 'gen_v10' }),
        completed('http://cdn.muapi.test/a.png'),
      )

      expect(voice.voice.mock.calls[0][1]).toMatchObject({
        operation: 'generation.undelivered',
        text: "that one finished but i couldn't deliver it.",
        tail: 'the error was: the result link is not https',
      })
      expect(channel.send.mock.calls[0][0].content).toBe(
        "<@u1> ugh, it got made but i can't post it.\nthe error was: the result link is not https",
      )
      expect(repo.row.status).toBe('failed')
    })

    it('posts the fixed failure text when voicing falls back', async () => {
      await run(
        makeJob({ id: 'gen_v11' }),
        completed('http://cdn.muapi.test/a.png'),
      )
      expect(channel.send.mock.calls[0][0].content).toBe(
        "<@u1> that one finished but i couldn't deliver it.\nthe error was: the result link is not https",
      )
    })
  })
})
