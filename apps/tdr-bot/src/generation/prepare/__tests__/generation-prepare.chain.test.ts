import { DownloadJobStatus } from '@lilnas/utils/download/types'
import { Logger } from '@nestjs/common'

import {
  chainHarness,
  draft,
  stepInput,
  STORAGE,
} from 'src/generation/__tests__/helpers/chain-harness'
import { GenerationPrepareService } from 'src/generation/prepare/generation-prepare.service'

jest.mock('nanoid', () => {
  let n = 0
  return { nanoid: () => `n${++n}` }
})

jest.mock('discord.js', () => ({ Client: class Client {} }))

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
})

/** A two-step chain from a page link, and a worker whose download ends `ended`. */
async function fetching(ended: Record<string, unknown>) {
  const h = chainHarness()
  await h.service.requestChain([
    draft({
      taskType: 'video-to-video',
      model: 'restyle',
      values: { prompt: 'make it snow' },
      inputs: [
        {
          ref: 'L1',
          kind: 'page',
          source: 'page',
          use: 'source',
          url: 'https://www.instagram.com/reel/abc/',
        },
      ],
    }),
    draft({
      taskType: 'video-to-video',
      model: 'restyle',
      values: { prompt: 'as a cartoon' },
      inputs: [stepInput(1, 'video')],
    }),
  ])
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
  return { h, run }
}

const DONE = {
  status: DownloadJobStatus.Completed,
  media: {
    type: 'video',
    downloadUrls: [`${STORAGE}/videos/d1/0.mp4`],
  },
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
