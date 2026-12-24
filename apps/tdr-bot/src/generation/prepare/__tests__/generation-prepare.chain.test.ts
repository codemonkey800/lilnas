import { DownloadJobStatus } from '@lilnas/utils/download/types'
import { Logger } from '@nestjs/common'

import {
  chainHarness,
  draft,
  fakeDownloads,
  stepInput,
  STORAGE,
  SWAP_MODEL,
  USER,
} from 'src/generation/__tests__/helpers/chain-harness'
import { GenerationInput } from 'src/generation/generation.types'
import { GenerationPrepareService } from 'src/generation/prepare/generation-prepare.service'
import { GenerationDraft } from 'src/generation/service/generation.service'

jest.mock('nanoid', () => {
  let n = 0
  return { nanoid: () => `n${++n}` }
})

jest.mock('discord.js', () => ({ Client: class Client {} }))

const PAGE: GenerationInput = {
  ref: 'L1',
  kind: 'page',
  source: 'page',
  use: 'source',
  url: 'https://www.instagram.com/reel/abc/',
}

const fromLink = () =>
  draft({
    taskType: 'video-to-video',
    model: 'restyle',
    values: { prompt: 'make it snow' },
    inputs: [PAGE],
  })

const onFirstStep = () => [
  fromLink(),
  draft({
    taskType: 'video-to-video',
    model: 'restyle',
    values: { prompt: 'as a cartoon' },
    inputs: [stepInput(1, 'video')],
  }),
]

/** A picture of a wizard, then the person in a linked video swapped for it. */
const swapPerson = () =>
  draft({
    taskType: 'video-to-video',
    model: 'swap',
    values: { prompt: 'replace the person with the wizard' },
    inputs: [PAGE, { ...stepInput(1), use: 'reference' }],
  })

const onLaterStep = () => [draft(), swapPerson()]

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
})

/** A chain with a page link, and a worker whose download ends `ended`. */
async function fetching(
  ended: Record<string, unknown>,
  drafts: GenerationDraft[] = onFirstStep(),
) {
  const h = chainHarness([SWAP_MODEL])
  await h.service.requestChain(drafts)
  const download = {
    createJob: jest.fn(async () => ({ id: 'd1' })),
    waitForJob: jest.fn(async () => ended),
    cancelJob: jest.fn(async () => undefined),
  }
  const worker = new GenerationPrepareService(
    h.jobs as never,
    h.service,
    h.delivery,
    { forDiscord: () => download } as never,
    h.discord as never,
  )
  const run = async () => {
    await worker.tick()
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setImmediate(resolve))
      if (h.posts.length > 0) return
    }
  }
  return { h, run, download }
}

const VIDEO = `${STORAGE}/videos/d1/0.mp4`

const DONE = {
  status: DownloadJobStatus.Completed,
  media: { type: 'video', downloadUrls: [VIDEO] },
}

describe('preparing a chain', () => {
  it('asks one price for every step once the video is in', async () => {
    const { h, run } = await fetching(DONE)

    await run()

    expect(h.jobs.statuses()).toEqual([
      'awaiting_confirmation',
      'awaiting_confirmation',
    ])
    const [notice] = h.notices
    expect(notice.operation).toBe('generation.preparedPrice')
    expect(notice.text).toContain('got the video.')
    expect(notice.text).toContain('step 1 with restyle')
    expect(notice.text).toContain('step 2 with restyle')
    expect(notice.text).toContain('**yes**')
    expect(h.posts[0].content).not.toContain('step 1 of 2:')
  })

  it('runs none of the steps when the download fails', async () => {
    const { h, run } = await fetching({
      status: DownloadJobStatus.Failed,
      error: 'private video',
    })

    await run()

    expect(h.jobs.statuses()).toEqual(['failed', 'cancelled'])
    expect(h.notices[0]).toMatchObject({
      operation: 'generation.downloadFailed',
      text: expect.stringContaining('none of the steps were run or charged.'),
      require: [/attach/i, 'none of the steps'],
    })
  })
})

describe('preparing a chain with a link in a later step', () => {
  beforeEach(() => {
    process.env.MINIO_PUBLIC_URL = STORAGE
    global.fetch = fakeDownloads() as unknown as typeof fetch
  })

  it('fetches it onto that step, then starts the chain', async () => {
    const { h, run, download } = await fetching(DONE, onLaterStep())

    await run()

    expect(download.createJob).toHaveBeenCalledWith({ url: PAGE.url })
    expect(h.jobs.all()[1].inputs[0]).toMatchObject({
      kind: 'video',
      url: VIDEO,
      downloadJobId: 'd1',
    })
    expect(h.jobs.statuses()).toEqual(['submitted', 'waiting'])
    expect(h.notices[0].operation).toBe('generation.prepared')

    h.finish('req-1', {})
    await h.tick()

    expect(h.muapi.submit).toHaveBeenLastCalledWith('/api/v1/swap', {
      prompt: 'replace the person with the wizard',
      video_url: VIDEO,
      image_url: h.jobs.all()[0].outputs[0].publicUrl,
    })
  })

  it('runs and charges nothing when that download fails', async () => {
    const { h, run } = await fetching(
      { status: DownloadJobStatus.Failed, error: 'private video' },
      onLaterStep(),
    )

    await run()

    expect(h.jobs.statuses()).toEqual(['failed', 'cancelled'])
    expect(h.muapi.estimateCost).not.toHaveBeenCalled()
    expect(h.muapi.submit).not.toHaveBeenCalled()
    await expect(h.jobs.spentSince()).resolves.toBe(0)
    expect(h.notices[0]).toMatchObject({
      operation: 'generation.downloadFailed',
      text: expect.stringContaining('none of the steps were run or charged.'),
    })
  })

  it('fetches the link of every step that has one', async () => {
    const { h, run, download } = await fetching(DONE, [
      fromLink(),
      swapPerson(),
    ])

    await run()

    expect(download.createJob).toHaveBeenCalledTimes(2)
    expect(h.jobs.all().flatMap(row => row.inputs.map(i => i.kind))).toEqual([
      'video',
      'video',
      'image',
    ])
  })

  it('waits on the download job that step already has', async () => {
    const { h, run, download } = await fetching(DONE, onLaterStep())
    const [, second] = h.jobs.all()
    await h.jobs.update(second.id, {
      inputs: [{ ...PAGE, downloadJobId: 'd0' }, second.inputs[1]],
    })

    await run()

    expect(download.createJob).not.toHaveBeenCalled()
    expect(download.waitForJob).toHaveBeenCalledWith('d0', expect.anything())
  })

  it('cancels a download created after the chain was cancelled', async () => {
    const { h, run, download } = await fetching(DONE, onLaterStep())
    download.createJob.mockImplementation(async () => {
      await h.service.cancel(h.jobs.all()[0].id, USER)
      return { id: 'd1' }
    })

    await run()

    expect(download.cancelJob).toHaveBeenCalledWith('d1')
    expect(download.waitForJob).not.toHaveBeenCalled()
    expect(h.jobs.statuses()).toEqual(['cancelled', 'cancelled'])
    expect(h.notices).toEqual([])
  })
})
