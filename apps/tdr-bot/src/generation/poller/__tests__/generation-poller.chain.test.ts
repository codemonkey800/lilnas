import { Logger } from '@nestjs/common'

import {
  animate,
  chainHarness,
  draft,
  fakeDownloads,
  NOW,
  STORAGE,
  USER,
} from 'src/generation/__tests__/helpers/chain-harness'
import { JOB_TIMEOUT_MS } from 'src/generation/poller/generation-poller.service'

jest.mock('nanoid', () => {
  let n = 0
  return { nanoid: () => `n${++n}` }
})

jest.mock('discord.js', () => ({
  Client: class Client {},
  DiscordAPIError: class DiscordAPIError extends Error {},
}))

const realFetch = global.fetch

beforeEach(() => {
  process.env.MINIO_PUBLIC_URL = STORAGE
  global.fetch = fakeDownloads() as unknown as typeof fetch
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  global.fetch = realFetch
})

const started = async () => {
  const h = chainHarness()
  await h.service.requestChain([draft(), animate()])
  return h
}

describe('the poller with a chain', () => {
  it('runs the steps one after the other to the end', async () => {
    const h = await started()

    h.finish('req-1', {})
    await h.tick()

    expect(h.jobs.statuses()).toEqual(['completed', 'submitted'])
    const [first] = h.jobs.all()
    // our copy of the first result, not MuAPI's own link
    expect(h.muapi.submit).toHaveBeenLastCalledWith('/api/v1/anim', {
      prompt: 'it walks',
      duration: 5,
      image_url: first.outputs[0].publicUrl,
    })
    expect(first.outputs[0].publicUrl.startsWith(STORAGE)).toBe(true)

    h.finish('req-2', { outputs: ['https://cdn.muapi.ai/outputs/walk.mp4'] })
    await h.tick(new Date(NOW.getTime() + 60_000))

    expect(h.jobs.statuses()).toEqual(['completed', 'completed'])
    expect(h.posts.map(post => post.content)).toEqual([
      "step 1 of 2: here's your image (img, $0.01)",
      `<@${USER}> here's your video (anim, $0.20)`,
    ])
  })

  it('tells of a timed out step and drops the rest', async () => {
    const h = await started()

    await h.tick(new Date(NOW.getTime() + JOB_TIMEOUT_MS + 1))

    expect(h.jobs.statuses()).toEqual(['failed', 'cancelled'])
    expect(h.posts[0].content).toContain('step 1 of 2: i gave up waiting')
    expect(h.posts[0].content).toContain('not run or charged')
  })

  it('tells of a step lost during its submit and drops the rest', async () => {
    const h = await started()
    await h.jobs.update(h.jobs.all()[0].id, { muapiRequestId: null })

    await h.tick()

    expect(h.jobs.statuses()).toEqual(['failed', 'cancelled'])
    expect(h.notices[0].require).toEqual([
      'may still have charged',
      'step 1 of 2',
      'not run or charged',
    ])
  })
})
