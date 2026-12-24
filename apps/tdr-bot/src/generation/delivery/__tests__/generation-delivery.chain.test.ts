import { Logger } from '@nestjs/common'
import { DiscordAPIError } from 'discord.js'

import {
  animate,
  ChainHarness,
  chainHarness,
  draft,
  fakeDownloads,
  restyle,
  USER,
} from 'src/generation/__tests__/helpers/chain-harness'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import { MuapiResult } from 'src/generation/muapi/muapi.schemas'

jest.mock('nanoid', () => {
  let n = 0
  return { nanoid: () => `n${++n}` }
})

jest.mock('discord.js', () => ({
  Client: class Client {},
  DiscordAPIError: class DiscordAPIError extends Error {
    constructor(readonly code: number) {
      super('Discord API Error')
    }
  },
}))

const completed: MuapiResult = {
  id: 'req-1',
  status: 'completed',
  outputs: ['https://cdn.muapi.ai/outputs/knight.png'],
  error: null,
  raw: {},
}

const failed: MuapiResult = {
  id: 'req-1',
  status: 'failed',
  outputs: [],
  error: 'model exploded',
  raw: {},
}

const realFetch = global.fetch

beforeEach(() => {
  process.env.MINIO_PUBLIC_URL = 'https://storage.lilnas.io'
  global.fetch = fakeDownloads() as unknown as typeof fetch
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  global.fetch = realFetch
})

/** A started chain whose step `step` (0-based) is ready to be delivered. */
async function chainAt(step: number, drafts = [draft(), animate()]) {
  const h = chainHarness()
  await h.service.requestChain(drafts)
  const row = h.jobs.all()[step]
  const job = (await h.jobs.update(row.id, { status: 'delivering' }))!
  return { h, job }
}

const lastPost = (h: ChainHarness) => h.posts[h.posts.length - 1]

describe('delivering an intermediate step', () => {
  it('posts it without a mention, marked with its place', async () => {
    const { h, job } = await chainAt(0)

    await h.delivery.deliver(job, completed)

    expect(h.posts).toHaveLength(1)
    expect(h.posts[0]).toMatchObject({
      content: "step 1 of 2: here's your image (img, $0.01)",
      allowedMentions: { users: [] },
    })
    expect(h.posts[0].files).toHaveLength(1)
    expect(h.notices[0]).toMatchObject({
      operation: 'generation.stepResult',
      require: ['step 1 of 2', 'img', '$0.01'],
    })
  })

  it('writes the thread note and starts the next step', async () => {
    const { h, job } = await chainAt(0)

    await h.delivery.deliver(job, completed)

    expect(h.thread[0]).toContain('step 1 of 2')
    expect(h.thread[0]).toContain(`(job ${job.id})`)
    expect(h.thread[0]).not.toContain('<@')
    expect(h.jobs.statuses()).toEqual(['completed', 'submitted'])
  })

  it('says the next step could not start, with a mention', async () => {
    const { h, job } = await chainAt(0, [draft(), animate(), restyle(2)])
    h.muapi.submit.mockRejectedValueOnce(
      new MuapiError('no credit', { status: 402 }),
    )

    await h.delivery.deliver(job, completed)

    expect(h.jobs.statuses()).toEqual(['completed', 'failed', 'cancelled'])
    expect(lastPost(h)).toMatchObject({
      content: `<@${USER}> step 2 of 3: i couldn't start that generation: no credit the later steps were not run or charged.`,
      allowedMentions: { users: [USER] },
    })
    expect(h.notices.at(-1)).toMatchObject({
      operation: 'generation.stepFailed',
      require: ['step 2 of 3', 'not run or charged'],
    })
  })

  it('does not start the next step for a chain cancelled meanwhile', async () => {
    const { h, job } = await chainAt(0)
    await h.service.cancel(job.id, USER)

    await h.delivery.deliver(job, completed)

    expect(h.jobs.statuses()).toEqual(['completed', 'cancelled'])
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
  })
})

describe('delivering the last step', () => {
  it('is delivered as usual, with its thread note', async () => {
    const { h, job } = await chainAt(1)

    await h.delivery.deliver(job, {
      ...completed,
      outputs: ['https://cdn.muapi.ai/outputs/walk.mp4'],
    })

    expect(h.posts[0]).toMatchObject({
      content: `<@${USER}> here's your video (anim, $0.20)`,
      allowedMentions: { users: [USER] },
    })
    expect(h.notices[0].operation).toBe('generation.result')
    expect(h.thread[0]).toContain(`(job ${job.id})`)
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
  })
})

describe('a step that fails', () => {
  it('names the step and drops the ones after it', async () => {
    const { h, job } = await chainAt(0, [draft(), animate(), restyle(2)])

    await h.delivery.deliver(job, failed)

    expect(h.jobs.statuses()).toEqual(['failed', 'cancelled', 'cancelled'])
    expect(h.posts[0].content).toBe(
      `<@${USER}> step 1 of 3: that one failed. you weren't charged. the later steps were not run or charged.\nthe error was: model exploded`,
    )
    expect(h.notices[0].require).toEqual([
      "weren't charged",
      'step 1 of 3',
      'not run or charged',
    ])
    await expect(h.jobs.spentSince()).resolves.toBe(0)
  })

  it('says nothing of later steps when it is the last', async () => {
    const { h, job } = await chainAt(1)

    await h.delivery.deliver(job, failed)

    expect(h.posts[0].content).toContain('step 2 of 2: that one failed.')
    expect(h.posts[0].content).not.toContain('later steps')
  })

  it('drops the later steps when there is nowhere to post', async () => {
    const { h, job } = await chainAt(0)
    const gone = new (
      DiscordAPIError as unknown as new (code: number) => Error
    )(10003)
    h.discord.channels.fetch.mockRejectedValue(gone)

    await h.delivery.deliver(job, completed)

    expect(h.jobs.statuses()).toEqual(['failed', 'cancelled'])
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
  })
})
