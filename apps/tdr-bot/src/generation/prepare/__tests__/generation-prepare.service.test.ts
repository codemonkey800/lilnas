import { DownloadApiError } from '@lilnas/utils/download/client'
import {
  DownloadJob,
  DownloadJobStatus,
  DownloadType,
} from '@lilnas/utils/download/types'
import { Logger } from '@nestjs/common'

import { GenerationInput, JobStatus } from 'src/generation/generation.types'
import { GenerationInputResolver } from 'src/generation/inputs/generation-input-resolver.service'
import {
  GenerationJob,
  NewGenerationJob,
} from 'src/generation/jobs/generation-jobs.repository'
import { GenerationPrepareService } from 'src/generation/prepare/generation-prepare.service'
import {
  GenerationService,
  NOT_PREPARING,
  RequestResult,
} from 'src/generation/service/generation.service'
import type { Notice } from 'src/generation/voice/generation-voice.service'
import { keepsFacts } from 'src/generation/voice/voice'
import { DownloadClientFactory } from 'src/media-operations/request-handling/download-client.factory'
import { DiscordIdentity } from 'src/media-operations/request-handling/types/request-context.type'

const USER = '111111111111111111'
const PAGE_URL = 'https://www.instagram.com/reel/abc/'
const STORAGE = 'https://storage.lilnas.io'
const VIDEO_URL = `${STORAGE}/videos/d1/part0.mp4`

const PAGE: GenerationInput = {
  ref: 'L1',
  kind: 'page',
  source: 'page',
  use: 'source',
  url: PAGE_URL,
  name: PAGE_URL,
}

function row(over: Partial<GenerationJob> = {}): GenerationJob {
  return {
    id: 'gen_a',
    userId: USER,
    userName: 'Jeremy',
    guildId: 'g1',
    channelId: 'c1',
    requestMessageId: 'm1',
    status: 'preparing',
    taskType: 'video-to-video',
    model: 'edit-test',
    endpoint: '/api/v1/edit-test',
    body: { draft: { values: { prompt: 'make it snow' } } },
    inputs: [PAGE],
    promptSummary: 'make it snow',
    estimatedCostUsd: null,
    costNote: null,
    muapiRequestId: null,
    outputs: [],
    error: null,
    deliveryMessageId: null,
    chainId: null,
    stepIndex: 0,
    nextPollAt: null,
    pollCount: 0,
    deliveryAttempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    submittedAt: null,
    completedAt: null,
    ...over,
  }
}

function downloadJob(
  status: DownloadJobStatus,
  over: { downloadUrls?: string[]; error?: string } = {},
): DownloadJob {
  return {
    id: 'd1',
    status,
    error: over.error,
    media: {
      type: DownloadType.Video,
      sourceUrl: PAGE_URL,
      downloadUrls: over.downloadUrls,
    },
  } as unknown as DownloadJob
}

const completed = (urls = [VIDEO_URL]) =>
  downloadJob(DownloadJobStatus.Completed, { downloadUrls: urls })

const flush = async () => {
  for (let i = 0; i < 50; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

class FakeJobs {
  rows = new Map<string, GenerationJob>()

  add(job: GenerationJob = row()): GenerationJob {
    this.rows.set(job.id, job)
    return job
  }

  get only(): GenerationJob {
    expect(this.rows.size).toBe(1)
    return [...this.rows.values()][0]
  }

  insert = jest.fn()

  listByStatus = jest.fn(async (statuses: JobStatus[]) =>
    [...this.rows.values()]
      .filter(job => statuses.includes(job.status))
      .map(job => ({ ...job })),
  )

  findById = jest.fn(async (id: string) => {
    const job = this.rows.get(id)
    return job ? { ...job } : null
  })

  countActive = jest.fn(async () => 0)

  update = jest.fn(async (id: string, patch: Partial<NewGenerationJob>) => {
    const job = this.rows.get(id)
    if (!job) return null
    Object.assign(job, patch)
    return { ...job }
  })

  transition = jest.fn(
    async (
      id: string,
      from: JobStatus | JobStatus[],
      patch: Partial<NewGenerationJob>,
    ) => {
      const job = this.rows.get(id)
      const allowed = Array.isArray(from) ? from : [from]
      if (!job || !allowed.includes(job.status)) return null
      Object.assign(job, patch)
      return { ...job }
    },
  )
}

/** A download that finishes when the test says, or gives up with the signal. */
function fakeDownload() {
  let finish: (job: DownloadJob) => void = () => undefined
  const finished = new Promise<DownloadJob>(resolve => {
    finish = resolve
  })
  const client = {
    createJob: jest.fn(async () => downloadJob(DownloadJobStatus.Pending)),
    waitForJob: jest.fn(
      (_id: string, { signal }: { signal: AbortSignal }) =>
        new Promise<DownloadJob>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason))
          void finished.then(resolve)
        }),
    ),
    cancelJob: jest.fn(async () => downloadJob(DownloadJobStatus.Cancelled)),
  }
  return { client, finish: (job: DownloadJob) => finish(job) }
}

function setup(options: { timeoutMs?: number; service?: unknown } = {}) {
  const jobs = new FakeJobs()
  const download = fakeDownload()
  const downloads = {
    forDiscord: jest.fn<typeof download.client, [DiscordIdentity]>(
      () => download.client,
    ),
  }
  const discord = {
    isReady: jest.fn(() => true),
    users: {
      fetch: jest.fn(async () => ({
        username: 'jeremy_h',
        globalName: 'Jeremy',
      })),
    },
  }
  const notify = jest.fn<
    Promise<void>,
    [GenerationJob, Notice, { skill: string; data: unknown }?]
  >(async () => undefined)
  const continuePrepared = jest.fn<Promise<RequestResult>, [string]>(
    async id => {
      const job = jobs.rows.get(id) as GenerationJob
      Object.assign(job, { status: 'submitted', estimatedCostUsd: 0.4 })
      return { kind: 'submitted', job: { ...job } }
    },
  )
  const service = options.service ?? { continuePrepared }
  const worker = new GenerationPrepareService(
    jobs as never,
    service as never,
    { notify } as never,
    downloads as never,
    discord as never,
    options.timeoutMs ? { timeoutMs: options.timeoutMs } : undefined,
  )
  const run = async () => {
    await worker.tick()
    await flush()
  }
  const notice = (): Notice => {
    expect(notify).toHaveBeenCalledTimes(1)
    return notify.mock.calls[0][1]
  }
  return {
    worker,
    jobs,
    download,
    downloads,
    discord,
    notify,
    continuePrepared,
    run,
    notice,
  }
}

/**
 * Creates the download job through the real client, so the identity becomes
 * real headers: `new Headers` refuses what Node's fetch would.
 */
function useRealCreateJob(t: ReturnType<typeof setup>) {
  const sent: Headers[] = []
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    sent.push(new Headers(init?.headers))
    return {
      ok: true,
      json: async () => downloadJob(DownloadJobStatus.Pending),
    } as Response
  })
  const factory = new DownloadClientFactory()
  t.download.client.createJob.mockImplementation(async () => {
    const [identity] = t.downloads.forDiscord.mock.calls[0]
    return factory.forDiscord(identity).createJob({ url: PAGE_URL })
  })
  return sent
}

/** The notice posts as it is, so its fixed text must carry what it requires. */
function expectComplete(notice: Notice) {
  expect(keepsFacts(notice.text, notice.require ?? [])).toBe(true)
}

describe('GenerationPrepareService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
  })

  it('downloads as the requesting user and keeps the job id and the video', async () => {
    const t = setup()
    t.jobs.add()

    await t.run()

    expect(t.downloads.forDiscord).toHaveBeenCalledWith({
      userId: USER,
      username: 'jeremy_h',
      displayName: 'Jeremy',
    })
    expect(t.download.client.createJob).toHaveBeenCalledWith({ url: PAGE_URL })
    expect(t.jobs.only.inputs[0]).toMatchObject({
      kind: 'page',
      downloadJobId: 'd1',
    })
    expect(t.continuePrepared).not.toHaveBeenCalled()

    t.download.finish(completed())
    await flush()

    expect(t.jobs.only.inputs[0]).toMatchObject({
      kind: 'video',
      source: 'page',
      url: VIDEO_URL,
      downloadJobId: 'd1',
    })
    expect(t.continuePrepared).toHaveBeenCalledWith('gen_a')
  })

  it('does not start a job it is already working on', async () => {
    const t = setup()
    t.jobs.add()

    await t.run()
    await t.run()

    expect(t.download.client.createJob).toHaveBeenCalledTimes(1)
  })

  it('does nothing while Discord is not ready', async () => {
    const t = setup()
    t.jobs.add()
    t.discord.isReady.mockReturnValue(false)

    await t.run()

    expect(t.jobs.listByStatus).not.toHaveBeenCalled()
  })

  it('falls back to the stored name when Discord cannot give the user', async () => {
    const t = setup()
    t.jobs.add()
    t.discord.users.fetch.mockRejectedValue(new Error('unknown user'))

    await t.run()

    expect(t.downloads.forDiscord).toHaveBeenCalledWith({
      userId: USER,
      username: 'Jeremy',
    })
  })

  it.each([
    ['an emoji', 'Jeremy 🎉'],
    ['Japanese characters', 'ジェレミー'],
  ])('fetches the video for a display name with %s', async (_label, name) => {
    const t = setup()
    const sent = useRealCreateJob(t)
    t.jobs.add(row({ userName: name }))
    t.discord.users.fetch.mockResolvedValue({
      username: 'jeremy_h',
      globalName: name,
    })

    await t.run()

    expect(t.notify).not.toHaveBeenCalled()
    expect(t.jobs.only.inputs[0].downloadJobId).toBe('d1')
    expect(sent).toHaveLength(1)
    expect(sent[0].get('x-discord-username')).toBe('jeremy_h')
    expect(sent[0].has('x-discord-display-name')).toBe(false)
  })

  it('fetches the video when the lookup fails and the stored name has an emoji', async () => {
    const t = setup()
    const sent = useRealCreateJob(t)
    t.jobs.add(row({ userName: 'Jeremy 🎉' }))
    t.discord.users.fetch.mockRejectedValue(new Error('unknown user'))

    await t.run()

    expect(t.notify).not.toHaveBeenCalled()
    expect(t.jobs.only.inputs[0].downloadJobId).toBe('d1')
    expect(sent).toHaveLength(1)
    expect(sent[0].get('x-discord-username')).toBe(USER)
  })

  describe('after the download', () => {
    async function finishWith(
      result: (job: GenerationJob) => RequestResult,
      urls?: string[],
    ) {
      const t = setup()
      t.jobs.add()
      t.continuePrepared.mockImplementation(async () => result(t.jobs.only))
      await t.run()
      t.download.finish(completed(urls))
      await flush()
      return t
    }

    it('says it has started, with the price', async () => {
      const t = await finishWith(job => ({
        kind: 'submitted',
        job: { ...job, status: 'submitted', estimatedCostUsd: 0.4 },
      }))

      const notice = t.notice()
      expect(notice.operation).toBe('generation.prepared')
      expect(notice.text).toContain('edit-test')
      expect(notice.text).toContain('$0.40')
      expect(notice.require).toEqual(['edit-test', '$0.40'])
      expectComplete(notice)
      expect(t.notify.mock.calls[0][2]).toBeUndefined()
    })

    it('asks yes or no with the price, and routes the answer to the skill', async () => {
      const t = await finishWith(job => ({
        kind: 'needs_confirmation',
        job: { ...job, status: 'awaiting_confirmation' },
        costUsd: 1.5,
      }))

      const notice = t.notice()
      expect(notice.operation).toBe('generation.preparedPrice')
      expect(notice.require).toEqual([
        'edit-test',
        '$1.50',
        /\byes\b/i,
        /\bno\b/i,
      ])
      expectComplete(notice)
      expect(t.notify.mock.calls[0][0].requestMessageId).toBe('m1')
      expect(t.notify.mock.calls[0][2]).toEqual({
        skill: 'generation',
        data: { stage: 'confirm', jobId: 'gen_a' },
      })
    })

    it('says so when the link held several videos and it used the first', async () => {
      const t = await finishWith(
        job => ({ kind: 'submitted', job: { ...job, status: 'submitted' } }),
        [VIDEO_URL, `${STORAGE}/videos/d1/part1.mp4`],
      )

      expect(t.jobs.only.inputs[0].url).toBe(VIDEO_URL)
      const notice = t.notice()
      expect(notice.text).toContain('2 videos, so i used the first one')
      expectComplete(notice)
    })

    it.each<[string, RequestResult, string]>([
      [
        'refused',
        { kind: 'refused', reason: 'daily_cap', message: 'over the limit' },
        'over the limit',
      ],
      [
        'incapable',
        {
          kind: 'incapable',
          reasons: ['it takes no video'],
          alternatives: [{ name: 'other-model' } as never],
        },
        'it takes no video. these could: other-model',
      ],
      [
        'invalid',
        {
          kind: 'invalid',
          issues: [{ field: 'prompt', message: 'is required' }],
        },
        'prompt: is required',
      ],
      ['error', { kind: 'error', message: 'gone' }, 'gone'],
    ])(
      'marks a %s job failed and tells the user',
      async (_kind, result, reason) => {
        const t = await finishWith(() => result)

        expect(t.jobs.only).toMatchObject({ status: 'failed', error: reason })
        const notice = t.notice()
        expect(notice.operation).toBe('generation.preparedStopped')
        expect(notice.tail).toBe(reason)
      },
    )

    it('tells of a failed submit that already marked the row', async () => {
      const t = await finishWith(job => {
        job.status = 'failed'
        return { kind: 'error', message: 'may have charged' }
      })

      expect(t.notice().tail).toBe('may have charged')
    })

    it('says it cannot tell when MuAPI gave no answer', async () => {
      const t = await finishWith(() => ({
        kind: 'error',
        message: 'no answer',
        mayHaveCharged: true,
      }))

      expect(t.notice().text).toContain("can't tell if the generation started")
    })

    it('stays quiet about a job cancelled meanwhile', async () => {
      const t = await finishWith(job => {
        job.status = 'cancelled'
        return { kind: 'refused', reason: NOT_PREPARING, message: 'gone' }
      })

      expect(t.jobs.only.status).toBe('cancelled')
      expect(t.notify).not.toHaveBeenCalled()
    })

    it('fails the job when something unexpected throws', async () => {
      const t = setup()
      t.jobs.add()
      t.continuePrepared.mockRejectedValue(new Error('db down'))

      await t.run()
      t.download.finish(completed())
      await flush()

      expect(t.jobs.only).toMatchObject({ status: 'failed', error: 'db down' })
      expect(t.notice().operation).toBe('generation.preparedStopped')
    })
  })

  describe('a download that fails', () => {
    function expectFailure(t: ReturnType<typeof setup>, reason: string) {
      expect(t.jobs.only.status).toBe('failed')
      expect(t.continuePrepared).not.toHaveBeenCalled()
      const notice = t.notice()
      expect(notice.operation).toBe('generation.downloadFailed')
      expect(notice.text).toContain('try attaching the video instead')
      expect(notice.tail).toContain(reason)
      expectComplete(notice)
    }

    it('fails the job with the download error cut to 500 characters', async () => {
      const t = setup()
      t.jobs.add()

      await t.run()
      t.download.finish(
        downloadJob(DownloadJobStatus.Failed, { error: 'x'.repeat(900) }),
      )
      await flush()

      expectFailure(t, 'xxx')
      expect(t.notice().tail).toBe(`the error was: ${'x'.repeat(497)}...`)
      expect(t.download.client.cancelJob).toHaveBeenCalledWith('d1')
    })

    it.each([
      [
        'was cancelled on the download side',
        downloadJob(DownloadJobStatus.Cancelled),
        'cancelled',
      ],
      ['produced no video', completed([]), 'no video'],
    ])('fails a download that %s', async (_name, finished, reason) => {
      const t = setup()
      t.jobs.add()

      await t.run()
      t.download.finish(finished)
      await flush()

      expectFailure(t, reason)
    })

    it('fails when the download cannot be created, with what the service said', async () => {
      const t = setup()
      t.jobs.add()
      t.download.client.createJob.mockRejectedValue(
        new DownloadApiError(400, 'Bad Request', { message: 'bad url' }),
      )

      await t.run()

      expectFailure(t, 'bad url')
      expect(t.download.client.cancelJob).not.toHaveBeenCalled()
    })

    it('gives up after the time limit and cancels the download', async () => {
      const t = setup({ timeoutMs: 20 })
      t.jobs.add()

      await t.run()
      await new Promise(resolve => setTimeout(resolve, 60))
      await flush()

      expectFailure(t, 'timed out')
      expect(t.notice().text).toContain('took too long')
      expect(t.download.client.cancelJob).toHaveBeenCalledWith('d1')
    })

    it('still ends the job when the download cannot be cancelled', async () => {
      const t = setup()
      t.jobs.add()
      t.download.client.cancelJob.mockRejectedValue(new Error('404'))

      await t.run()
      t.download.finish(downloadJob(DownloadJobStatus.Failed))
      await flush()

      expectFailure(t, 'failed')
    })
  })

  describe('cancel', () => {
    it('cancels the download of a cancelled job and says nothing', async () => {
      const t = setup()
      t.jobs.add()
      await t.run()

      t.jobs.only.status = 'cancelled'
      await t.run()

      expect(t.download.client.cancelJob).toHaveBeenCalledWith('d1')
      expect(t.continuePrepared).not.toHaveBeenCalled()
      expect(t.notify).not.toHaveBeenCalled()
      expect(t.jobs.only.status).toBe('cancelled')
    })

    it('cancels a download created after the job was cancelled', async () => {
      const t = setup()
      t.jobs.add()
      t.download.client.createJob.mockImplementation(async () => {
        t.jobs.only.status = 'cancelled'
        return downloadJob(DownloadJobStatus.Pending)
      })

      await t.run()

      expect(t.download.client.cancelJob).toHaveBeenCalledWith('d1')
      expect(t.download.client.waitForJob).not.toHaveBeenCalled()
      expect(t.notify).not.toHaveBeenCalled()
    })
  })

  describe('restart', () => {
    it('leaves the download running and the row preparing on shutdown', async () => {
      const t = setup()
      t.jobs.add()
      await t.run()

      t.worker.onModuleDestroy()
      await flush()

      expect(t.jobs.only.status).toBe('preparing')
      expect(t.download.client.cancelJob).not.toHaveBeenCalled()
      expect(t.notify).not.toHaveBeenCalled()
    })

    it('waits on the stored download job again', async () => {
      const t = setup()
      t.jobs.add(row({ inputs: [{ ...PAGE, downloadJobId: 'd7' }] }))

      await t.run()
      t.download.finish(completed())
      await flush()

      expect(t.download.client.createJob).not.toHaveBeenCalled()
      expect(t.download.client.waitForJob).toHaveBeenCalledWith(
        'd7',
        expect.anything(),
      )
      expect(t.continuePrepared).toHaveBeenCalledWith('gen_a')
    })

    it('starts over without a download job id', async () => {
      const t = setup()
      t.jobs.add()

      await t.run()

      expect(t.download.client.createJob).toHaveBeenCalledTimes(1)
    })

    it('goes straight on when the video was already stored on the row', async () => {
      const t = setup()
      t.jobs.add(
        row({
          inputs: [
            { ...PAGE, kind: 'video', url: VIDEO_URL, downloadJobId: 'd1' },
          ],
        }),
      )

      await t.run()

      expect(t.download.client.createJob).not.toHaveBeenCalled()
      expect(t.download.client.waitForJob).not.toHaveBeenCalled()
      expect(t.continuePrepared).toHaveBeenCalledWith('gen_a')
    })
  })

  it('prices the video by the length read from our storage, on the same row', async () => {
    const saved = process.env.MINIO_PUBLIC_URL
    process.env.MINIO_PUBLIC_URL = STORAGE

    // an MP4 holding little but its movie header: 7 seconds at a timescale of 1000
    const box = (type: string, payload: Buffer) => {
      const header = Buffer.alloc(8)
      header.writeUInt32BE(8 + payload.length, 0)
      header.write(type, 4, 'latin1')
      return Buffer.concat([header, payload])
    }
    const mvhd = Buffer.alloc(32)
    mvhd.writeUInt32BE(1000, 12)
    mvhd.writeUInt32BE(7000, 16)
    const file = Buffer.concat([
      box('ftyp', Buffer.alloc(8)),
      box('moov', box('mvhd', mvhd)),
    ])
    const minio = {
      statObject: jest.fn(async () => ({ size: file.length })),
      getPartialObject: jest.fn(
        async (_b: string, _k: string, offset: number, length: number) =>
          (async function* () {
            yield file.subarray(offset, offset + length)
          })(),
      ),
    }
    const guard = {
      price: jest.fn(async () => ({ costUsd: 1.4, lengthUnknown: false })),
      decide: jest.fn(async () => ({ action: 'confirm', costUsd: 1.4 })),
    }
    const catalog = {
      detail: jest.fn(async () => ({
        name: 'edit-test',
        category: 'Video to Video',
        endpoint: '/api/v1/edit-test',
        properties: {
          prompt: { type: 'string' },
          video_url: { type: 'string', field: 'video' },
        },
        required: ['prompt', 'video_url'],
      })),
    }
    const jobsForService = new FakeJobs()
    const service = new GenerationService(
      {} as never,
      catalog as never,
      guard as never,
      jobsForService as never,
      new GenerationInputResolver(
        jobsForService as never,
        undefined,
        minio as never,
      ),
    )
    const t = setup({ service })
    t.jobs.add()
    jobsForService.rows = t.jobs.rows

    try {
      await t.run()
      t.download.finish(completed())
      await flush()

      expect(minio.getPartialObject).toHaveBeenCalledWith(
        'videos',
        'd1/part0.mp4',
        expect.any(Number),
        expect.any(Number),
      )
      expect(guard.price).toHaveBeenCalledWith(
        'edit-test',
        { prompt: 'make it snow', video_url: VIDEO_URL },
        { sourceVideoSec: 7, maxDuration: undefined },
      )
      expect(t.jobs.only).toMatchObject({
        id: 'gen_a',
        status: 'awaiting_confirmation',
        estimatedCostUsd: 1.4,
        inputs: [{ kind: 'video', url: VIDEO_URL, durationSec: 7 }],
      })
      expect(jobsForService.insert).not.toHaveBeenCalled()
      expect(t.notice().text).toContain('$1.40')
    } finally {
      if (saved === undefined) delete process.env.MINIO_PUBLIC_URL
      else process.env.MINIO_PUBLIC_URL = saved
    }
  })
})
