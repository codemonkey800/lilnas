import { Logger } from '@nestjs/common'
import { Client } from 'discord.js'

import { GenerationDeliveryService } from 'src/generation/delivery/generation-delivery.service'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import { MuapiResult } from 'src/generation/muapi/muapi.schemas'
import {
  CONFIRMATION_TTL_MS,
  GenerationPollerService,
  JOB_TIMEOUT_MS,
  nextPollDelayMs,
} from 'src/generation/poller/generation-poller.service'

jest.mock('discord.js', () => ({ Client: class Client {} }))

const T0 = new Date('2026-12-15T12:00:00Z')
const at = (ms: number) => new Date(T0.getTime() + ms)

const makeJob = (over: Partial<GenerationJob> = {}): GenerationJob => ({
  id: 'gen_a',
  userId: 'u1',
  userName: 'alice',
  guildId: 'g1',
  channelId: 'c1',
  requestMessageId: 'req1',
  status: 'submitted',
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
  nextPollAt: at(-1000),
  pollCount: 0,
  deliveryAttempts: 0,
  createdAt: at(-10_000),
  updatedAt: at(-10_000),
  submittedAt: at(-10_000),
  completedAt: null,
  ...over,
})

const result = (
  status: MuapiResult['status'],
  over: Partial<MuapiResult> = {},
): MuapiResult => ({
  id: 'm1',
  status,
  outputs: status === 'completed' ? ['https://cdn.muapi.ai/a.png'] : [],
  error: status === 'failed' ? 'boom' : null,
  raw: {},
  ...over,
})

const rateLimited = (retryAfterMs?: number) =>
  new MuapiError('rate limited', { status: 429, retryAfterMs })

describe('nextPollDelayMs', () => {
  it.each([
    [0, 3000],
    [29_999, 3000],
    [30_000, 10_000],
    [299_999, 10_000],
    [300_000, 30_000],
    [JOB_TIMEOUT_MS, 30_000],
  ])('a job %d ms old is polled again in %d ms', (age, delay) => {
    expect(nextPollDelayMs(age)).toBe(delay)
  })
})

describe('GenerationPollerService', () => {
  let repo: {
    listDuePolls: jest.Mock
    listByStatus: jest.Mock
    transition: jest.Mock
    update: jest.Mock
    expireStaleConfirmations: jest.Mock
  }
  let muapi: { configured: boolean; getResult: jest.Mock }
  let delivery: { deliver: jest.Mock; notify: jest.Mock }
  let client: { isReady: jest.Mock }
  let service: GenerationPollerService

  /** Runs one tick to the end, advancing the fake clock through the spacing sleeps. */
  async function tick(now: Date = T0): Promise<void> {
    const done = service.tick(now)
    await jest.advanceTimersByTimeAsync(10_000)
    await done
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 })
    repo = {
      listDuePolls: jest.fn().mockResolvedValue([]),
      listByStatus: jest.fn().mockResolvedValue([]),
      transition: jest
        .fn()
        .mockImplementation(async (id: string, _from, patch) =>
          makeJob({ id, ...patch }),
        ),
      update: jest.fn().mockResolvedValue(null),
      expireStaleConfirmations: jest.fn().mockResolvedValue(0),
    }
    muapi = {
      configured: true,
      getResult: jest.fn().mockResolvedValue(result('processing')),
    }
    delivery = {
      deliver: jest.fn().mockResolvedValue(undefined),
      notify: jest.fn().mockResolvedValue(undefined),
    }
    client = { isReady: jest.fn().mockReturnValue(true) }
    service = new GenerationPollerService(
      repo as unknown as GenerationJobsRepository,
      muapi as unknown as MuapiClient,
      delivery as unknown as GenerationDeliveryService,
      client as unknown as Client,
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  describe('polling', () => {
    it('takes up to 10 due jobs, oldest first, as the repository returns them', async () => {
      await tick()

      expect(repo.listDuePolls).toHaveBeenCalledWith(T0, 10)
    })

    it.each([
      ['queued', 20_000, 3000],
      ['pending', 20_000, 3000],
      ['processing', 2 * 60_000, 10_000],
      ['processing', 10 * 60_000, 30_000],
    ] as const)(
      'a %s job aged %d ms is polled again in %d ms and the poll is counted',
      async (status, ageMs, delayMs) => {
        muapi.getResult.mockResolvedValue(result(status))
        repo.listDuePolls.mockResolvedValue([
          makeJob({ submittedAt: at(-ageMs), pollCount: 4 }),
        ])

        await tick()

        expect(repo.transition).toHaveBeenCalledWith('gen_a', 'submitted', {
          nextPollAt: at(delayMs),
          pollCount: 5,
        })
        expect(delivery.deliver).not.toHaveBeenCalled()
      },
    )

    it('backs off as a job ages across ticks', async () => {
      const job = makeJob({ submittedAt: T0, nextPollAt: T0 })
      repo.listDuePolls.mockResolvedValue([job])
      const nextPolls: number[] = []
      repo.transition.mockImplementation(async (_id, _from, patch) => {
        nextPolls.push(patch.nextPollAt.getTime() - nowMs)
        return makeJob(patch)
      })

      let nowMs = T0.getTime()
      for (const ageMs of [0, 29_000, 31_000, 4 * 60_000, 6 * 60_000]) {
        nowMs = T0.getTime() + ageMs
        await tick(new Date(nowMs))
      }

      expect(nextPolls).toEqual([3000, 3000, 10_000, 10_000, 30_000])
    })

    it('uses the creation time for a job with no submittedAt', async () => {
      repo.listDuePolls.mockResolvedValue([
        makeJob({ submittedAt: null, createdAt: at(-60_000) }),
      ])

      await tick()

      expect(repo.transition).toHaveBeenCalledWith(
        'gen_a',
        'submitted',
        expect.objectContaining({ nextPollAt: at(10_000) }),
      )
    })

    it('polls the jobs one after another at least 250 ms apart', async () => {
      const calls: number[] = []
      muapi.getResult.mockImplementation(async () => {
        calls.push(Date.now())
        return result('processing')
      })
      repo.listDuePolls.mockResolvedValue([
        makeJob({ id: 'gen_1' }),
        makeJob({ id: 'gen_2' }),
        makeJob({ id: 'gen_3' }),
      ])

      await tick()

      expect(calls).toHaveLength(3)
      expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(250)
      expect(calls[2] - calls[1]).toBeGreaterThanOrEqual(250)
    })

    it('keeps the spacing across ticks', async () => {
      const calls: number[] = []
      muapi.getResult.mockImplementation(async () => {
        calls.push(Date.now())
        return result('processing')
      })
      repo.listDuePolls.mockResolvedValue([makeJob()])

      const first = service.tick(T0)
      await jest.advanceTimersByTimeAsync(0)
      await first
      const second = service.tick(at(1))
      await jest.advanceTimersByTimeAsync(1000)
      await second

      expect(calls).toHaveLength(2)
      expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(250)
    })

    it('does not overlap ticks', async () => {
      let release: (value: MuapiResult) => void = () => undefined
      muapi.getResult.mockReturnValue(
        new Promise<MuapiResult>(resolve => {
          release = resolve
        }),
      )
      repo.listDuePolls.mockResolvedValue([makeJob()])

      const first = service.tick(T0)
      await jest.advanceTimersByTimeAsync(0)
      await service.tick(at(1000))

      expect(repo.listDuePolls).toHaveBeenCalledTimes(1)
      release(result('processing'))
      await jest.advanceTimersByTimeAsync(0)
      await first

      await tick(at(2000))
      expect(repo.listDuePolls).toHaveBeenCalledTimes(2)
    })

    it('does nothing while Discord is not ready', async () => {
      client.isReady.mockReturnValue(false)

      await tick()

      expect(repo.listDuePolls).not.toHaveBeenCalled()
      expect(service.running).toBe(false)
    })

    it('does nothing when MuAPI is not configured', async () => {
      muapi.configured = false

      await tick()

      expect(repo.listDuePolls).not.toHaveBeenCalled()
      expect(repo.expireStaleConfirmations).not.toHaveBeenCalled()
    })

    it('survives a failing repository and ticks again', async () => {
      repo.listDuePolls.mockRejectedValueOnce(new Error('db down'))
      jest.spyOn(Logger.prototype, 'error').mockImplementation()

      await tick()
      await tick(at(1000))

      expect(repo.listDuePolls).toHaveBeenCalledTimes(2)
    })
  })

  describe('finished jobs', () => {
    it.each(['completed', 'failed', 'cancelled'] as const)(
      'moves a %s job to delivering and delivers it',
      async status => {
        const res = result(status)
        muapi.getResult.mockResolvedValue(res)
        repo.listDuePolls.mockResolvedValue([makeJob()])
        const moved = makeJob({ status: 'delivering' })
        repo.transition.mockResolvedValue(moved)

        await tick()

        expect(muapi.getResult).toHaveBeenCalledWith('m1')
        expect(repo.transition).toHaveBeenCalledWith('gen_a', 'submitted', {
          status: 'delivering',
        })
        expect(delivery.deliver).toHaveBeenCalledWith(moved, res)
      },
    )

    it('skips a job whose compare-and-set was lost', async () => {
      muapi.getResult.mockResolvedValue(result('completed'))
      repo.listDuePolls.mockResolvedValue([makeJob()])
      repo.transition.mockResolvedValue(null)

      await tick()

      expect(delivery.deliver).not.toHaveBeenCalled()
    })

    it('leaves the row in delivering when deliver throws, and carries on', async () => {
      muapi.getResult.mockResolvedValue(result('completed'))
      repo.listDuePolls.mockResolvedValue([
        makeJob({ id: 'gen_1' }),
        makeJob({ id: 'gen_2' }),
      ])
      delivery.deliver.mockRejectedValueOnce(new Error('s3 down'))
      jest.spyOn(Logger.prototype, 'error').mockImplementation()

      await tick()

      expect(delivery.deliver).toHaveBeenCalledTimes(2)
      const patches = repo.transition.mock.calls.map(call => call[2])
      expect(patches).toEqual([
        { status: 'delivering' },
        { status: 'delivering' },
      ])
    })

    it('polls the other jobs while one is still being delivered', async () => {
      muapi.getResult.mockResolvedValue(result('completed'))
      repo.listDuePolls.mockResolvedValue([
        makeJob({ id: 'gen_1' }),
        makeJob({ id: 'gen_2' }),
      ])
      delivery.deliver.mockReturnValue(new Promise(() => undefined))

      await tick()

      expect(delivery.deliver).toHaveBeenCalledTimes(2)
    })
  })

  describe('rate limiting', () => {
    const jobs = () => [makeJob({ id: 'gen_1' }), makeJob({ id: 'gen_2' })]

    it('pauses all polling for Retry-After', async () => {
      muapi.getResult.mockRejectedValueOnce(rateLimited(7000))
      repo.listDuePolls.mockResolvedValue(jobs())

      await tick(T0)

      expect(muapi.getResult).toHaveBeenCalledTimes(1)

      repo.listDuePolls.mockClear()
      await tick(at(6999))
      expect(repo.listDuePolls).not.toHaveBeenCalled()

      await tick(at(7000))
      expect(repo.listDuePolls).toHaveBeenCalledTimes(1)
    })

    it('starts at 5 seconds without Retry-After, doubles, and caps at 5 minutes', async () => {
      muapi.getResult.mockRejectedValue(rateLimited())
      repo.listDuePolls.mockResolvedValue(jobs())
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      let now = 0
      const pauses = [5, 10, 20, 40, 80, 160, 300, 300].map(s => s * 1000)
      for (const pause of pauses) {
        muapi.getResult.mockClear()
        await tick(at(now))
        expect(muapi.getResult).toHaveBeenCalledTimes(1)

        repo.listDuePolls.mockClear()
        await tick(at(now + pause - 1))
        expect(repo.listDuePolls).not.toHaveBeenCalled()

        now += pause
      }
    })

    it('fails no job because of a 429', async () => {
      muapi.getResult.mockRejectedValue(rateLimited())
      repo.listDuePolls.mockResolvedValue(jobs())

      await tick()

      expect(repo.transition).not.toHaveBeenCalled()
      expect(repo.update).not.toHaveBeenCalled()
      expect(delivery.notify).not.toHaveBeenCalled()
    })

    it('does not poll the rest of the batch after a 429', async () => {
      muapi.getResult.mockRejectedValueOnce(rateLimited())
      repo.listDuePolls.mockResolvedValue(jobs())

      await tick()

      expect(muapi.getResult).toHaveBeenCalledTimes(1)
    })

    it('ends the doubling sequence with a successful poll', async () => {
      repo.listDuePolls.mockResolvedValue([makeJob()])
      muapi.getResult
        .mockRejectedValueOnce(rateLimited())
        .mockRejectedValueOnce(rateLimited())
        .mockResolvedValueOnce(result('processing'))
        .mockRejectedValueOnce(rateLimited())
        .mockResolvedValue(result('processing'))

      await tick(at(0)) // 429: 5 s
      await tick(at(5000)) // 429: 10 s
      await tick(at(15_000)) // ok
      await tick(at(16_000)) // 429: back to 5 s
      muapi.getResult.mockClear()

      await tick(at(20_999))
      expect(muapi.getResult).not.toHaveBeenCalled()
      await tick(at(21_000))
      expect(muapi.getResult).toHaveBeenCalledTimes(1)
    })

    it('does not run confirmations or retries while paused', async () => {
      muapi.getResult.mockRejectedValueOnce(rateLimited(60_000))
      repo.listDuePolls.mockResolvedValue([makeJob()])
      await tick(T0)
      repo.expireStaleConfirmations.mockClear()
      repo.listByStatus.mockClear()

      await tick(at(30_000))

      expect(repo.expireStaleConfirmations).not.toHaveBeenCalled()
      expect(repo.listByStatus).not.toHaveBeenCalled()
    })
  })

  describe('failed polls', () => {
    it.each([
      [
        'a network error',
        new MuapiError('down', { status: 0, code: 'NETWORK_ERROR' }),
      ],
      ['a 503', new MuapiError('unavailable', { status: 503 })],
      ['a 404', new MuapiError('not found', { status: 404 })],
      ['a plain error', new Error('boom')],
    ])('retries after %s without failing the job', async (_name, error) => {
      muapi.getResult.mockRejectedValue(error)
      repo.listDuePolls.mockResolvedValue([makeJob({ pollCount: 2 })])
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      await tick()

      expect(repo.transition).toHaveBeenCalledTimes(1)
      expect(repo.transition).toHaveBeenCalledWith('gen_a', 'submitted', {
        nextPollAt: at(3000),
        pollCount: 2,
      })
      expect(delivery.notify).not.toHaveBeenCalled()
    })

    it('does not pause polling for other errors', async () => {
      muapi.getResult.mockRejectedValueOnce(new Error('boom'))
      repo.listDuePolls.mockResolvedValue([
        makeJob({ id: 'gen_1' }),
        makeJob({ id: 'gen_2' }),
      ])
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      await tick()

      expect(muapi.getResult).toHaveBeenCalledTimes(2)
    })
  })

  describe('a job stranded before its submit returned', () => {
    it('fails a job with no MuAPI request id and tells the user', async () => {
      repo.listDuePolls.mockResolvedValue([
        makeJob({ muapiRequestId: null, submittedAt: null }),
      ])
      const failed = makeJob({ status: 'failed', muapiRequestId: null })
      repo.transition.mockResolvedValue(failed)

      await tick()

      expect(repo.transition).toHaveBeenCalledWith('gen_a', 'submitted', {
        status: 'failed',
        error:
          'lost while it was being sent to MuAPI; it may have run and been charged',
      })
      expect(muapi.getResult).not.toHaveBeenCalled()
      expect(delivery.notify).toHaveBeenCalledWith(
        failed,
        expect.objectContaining({
          operation: 'generation.lost',
          require: ['may still have charged'],
        }),
      )
      const notice = delivery.notify.mock.calls[0][1]
      expect(notice.text).toContain('may still have charged')
      expect(notice.text).not.toContain('nothing should have been charged')
    })

    it('logs the lost job as a warning, not an error', async () => {
      repo.listDuePolls.mockResolvedValue([makeJob({ muapiRequestId: null })])
      repo.transition.mockResolvedValue(
        makeJob({ status: 'failed', muapiRequestId: null }),
      )
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation()

      await tick()

      expect(warn).toHaveBeenCalledWith(
        { jobId: 'gen_a' },
        'Submitted job has no request id',
      )
      expect(error).not.toHaveBeenCalled()
    })

    it('does not tell the user when someone else already moved the job', async () => {
      repo.listDuePolls.mockResolvedValue([makeJob({ muapiRequestId: null })])
      repo.transition.mockResolvedValue(null)

      await tick()

      expect(delivery.notify).not.toHaveBeenCalled()
    })

    it('still fails the job when the user cannot be told', async () => {
      repo.listDuePolls.mockResolvedValue([makeJob({ muapiRequestId: null })])
      delivery.notify.mockRejectedValue(new Error('channel gone'))
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      jest.spyOn(Logger.prototype, 'error').mockImplementation()

      await tick()

      expect(repo.transition).toHaveBeenCalledTimes(1)
    })
  })

  describe('timeout', () => {
    it('fails a job older than the limit and tells the user MuAPI may have charged', async () => {
      repo.listDuePolls.mockResolvedValue([
        makeJob({ submittedAt: at(-JOB_TIMEOUT_MS - 1) }),
      ])
      const failed = makeJob({ status: 'failed' })
      repo.transition.mockResolvedValue(failed)

      await tick()

      expect(repo.transition).toHaveBeenCalledWith('gen_a', 'submitted', {
        status: 'failed',
        error: 'timed out waiting for MuAPI',
      })
      expect(muapi.getResult).not.toHaveBeenCalled()
      expect(delivery.notify).toHaveBeenCalledWith(
        failed,
        expect.objectContaining({
          operation: 'generation.timeout',
          require: ['may still have charged'],
        }),
      )
    })

    it('still polls a job just inside the limit', async () => {
      repo.listDuePolls.mockResolvedValue([
        makeJob({ submittedAt: at(-JOB_TIMEOUT_MS) }),
      ])

      await tick()

      expect(muapi.getResult).toHaveBeenCalledTimes(1)
      expect(delivery.notify).not.toHaveBeenCalled()
    })

    it('does not tell the user when someone else already moved the job', async () => {
      repo.listDuePolls.mockResolvedValue([
        makeJob({ submittedAt: at(-JOB_TIMEOUT_MS - 1) }),
      ])
      repo.transition.mockResolvedValue(null)

      await tick()

      expect(delivery.notify).not.toHaveBeenCalled()
    })

    it('still fails the job when the user cannot be told', async () => {
      repo.listDuePolls.mockResolvedValue([
        makeJob({ submittedAt: at(-JOB_TIMEOUT_MS - 1) }),
      ])
      delivery.notify.mockRejectedValue(new Error('channel gone'))
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      await tick()

      expect(repo.transition).toHaveBeenCalledTimes(1)
    })
  })

  describe('rows in delivering', () => {
    const stuck = () => makeJob({ id: 'gen_d', status: 'delivering' })

    it('fetches a fresh result and retries delivery', async () => {
      const res = result('completed')
      muapi.getResult.mockResolvedValue(res)
      repo.listByStatus.mockResolvedValue([stuck()])

      await tick()

      expect(repo.listByStatus).toHaveBeenCalledWith(['delivering'])
      expect(muapi.getResult).toHaveBeenCalledWith('m1')
      expect(delivery.deliver).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'gen_d' }),
        res,
      )
    })

    it('retries each row at most once every 30 seconds', async () => {
      muapi.getResult.mockResolvedValue(result('completed'))
      repo.listByStatus.mockResolvedValue([stuck()])

      await tick(at(0))
      await tick(at(1000))
      await tick(at(29_999))
      expect(delivery.deliver).toHaveBeenCalledTimes(1)

      await tick(at(30_000))
      expect(delivery.deliver).toHaveBeenCalledTimes(2)
    })

    it('waits 30 seconds after a delivery that the poller itself started', async () => {
      muapi.getResult.mockResolvedValue(result('completed'))
      repo.listDuePolls.mockResolvedValue([makeJob({ id: 'gen_d' })])
      repo.transition.mockResolvedValue(stuck())
      delivery.deliver.mockRejectedValue(new Error('s3 down'))
      repo.listByStatus.mockResolvedValue([stuck()])
      jest.spyOn(Logger.prototype, 'error').mockImplementation()

      await tick(at(0))
      repo.listDuePolls.mockResolvedValue([])
      await tick(at(10_000))
      expect(delivery.deliver).toHaveBeenCalledTimes(1)

      await tick(at(30_000))
      expect(delivery.deliver).toHaveBeenCalledTimes(2)
    })

    it('leaves a row alone while it is being delivered right now', async () => {
      muapi.getResult.mockResolvedValue(result('completed'))
      repo.listByStatus.mockResolvedValue([stuck()])
      let finish: () => void = () => undefined
      delivery.deliver.mockReturnValue(
        new Promise<void>(resolve => {
          finish = resolve
        }),
      )

      await tick(at(0))
      await tick(at(60_000))
      expect(delivery.deliver).toHaveBeenCalledTimes(1)

      finish()
      await jest.advanceTimersByTimeAsync(0)
      await tick(at(120_000))
      expect(delivery.deliver).toHaveBeenCalledTimes(2)
    })

    it('skips the row when MuAPI has no terminal result or the poll fails', async () => {
      repo.listByStatus.mockResolvedValue([stuck()])
      muapi.getResult.mockResolvedValueOnce(result('processing'))
      muapi.getResult.mockRejectedValueOnce(new Error('boom'))
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      await tick(at(0))
      await tick(at(31_000))

      expect(delivery.deliver).not.toHaveBeenCalled()
      expect(repo.transition).not.toHaveBeenCalled()
    })

    it('fetches a row at most once every 30 seconds when the fetch fails', async () => {
      repo.listByStatus.mockResolvedValue([stuck()])
      muapi.getResult.mockRejectedValue(
        new MuapiError('not found', { status: 404 }),
      )
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      await tick(at(0))
      await tick(at(1000))
      expect(muapi.getResult).toHaveBeenCalledTimes(1)

      await tick(at(30_000))
      expect(muapi.getResult).toHaveBeenCalledTimes(2)
    })

    it('fetches a row at most once every 30 seconds when the result is not terminal', async () => {
      repo.listByStatus.mockResolvedValue([stuck()])
      muapi.getResult.mockResolvedValue(result('processing'))

      await tick(at(0))
      await tick(at(1000))
      expect(muapi.getResult).toHaveBeenCalledTimes(1)

      await tick(at(30_000))
      expect(muapi.getResult).toHaveBeenCalledTimes(2)
    })

    it('fails a row and tells the user once retries keep failing past the timeout', async () => {
      const old = makeJob({
        id: 'gen_d',
        status: 'delivering',
        submittedAt: at(-JOB_TIMEOUT_MS - 1),
      })
      const failed = makeJob({ id: 'gen_d', status: 'failed' })
      repo.listByStatus.mockResolvedValue([old])
      repo.transition.mockResolvedValue(failed)
      muapi.getResult.mockRejectedValue(
        new MuapiError('not found', { status: 404 }),
      )
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      await tick()

      expect(repo.transition).toHaveBeenCalledWith('gen_d', 'delivering', {
        status: 'failed',
        error: 'timed out waiting for MuAPI',
      })
      expect(delivery.notify).toHaveBeenCalledWith(
        failed,
        expect.objectContaining({ operation: 'generation.timeout' }),
      )
      expect(delivery.deliver).not.toHaveBeenCalled()
    })

    it('does not fail an old row on a 429', async () => {
      repo.listByStatus.mockResolvedValue([
        makeJob({
          id: 'gen_d',
          status: 'delivering',
          submittedAt: at(-JOB_TIMEOUT_MS - 1),
        }),
      ])
      muapi.getResult.mockRejectedValue(rateLimited(30_000))
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      await tick()

      expect(repo.transition).not.toHaveBeenCalled()
    })

    it('pauses on a 429 during a retry', async () => {
      repo.listByStatus.mockResolvedValue([stuck()])
      muapi.getResult.mockRejectedValue(rateLimited(30_000))

      await tick(at(0))
      repo.listDuePolls.mockClear()
      await tick(at(10_000))

      expect(repo.listDuePolls).not.toHaveBeenCalled()
    })
  })

  describe('stale confirmations', () => {
    it('expires confirmations older than the TTL, once a minute', async () => {
      repo.expireStaleConfirmations.mockResolvedValue(2)

      await tick(at(0))
      expect(repo.expireStaleConfirmations).toHaveBeenCalledWith(
        at(-CONFIRMATION_TTL_MS),
      )

      await tick(at(30_000))
      await tick(at(59_999))
      expect(repo.expireStaleConfirmations).toHaveBeenCalledTimes(1)

      await tick(at(60_000))
      expect(repo.expireStaleConfirmations).toHaveBeenCalledTimes(2)
      expect(repo.expireStaleConfirmations).toHaveBeenLastCalledWith(
        at(60_000 - CONFIRMATION_TTL_MS),
      )
    })

    it('keeps polling when expiring fails', async () => {
      repo.expireStaleConfirmations.mockRejectedValue(new Error('db down'))
      jest.spyOn(Logger.prototype, 'error').mockImplementation()

      await tick()

      expect(repo.listDuePolls).toHaveBeenCalled()
    })
  })

  describe('startup', () => {
    it('logs how many jobs are in flight and polls nothing itself', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation()
      repo.listByStatus.mockResolvedValue([
        makeJob({ id: 'gen_1' }),
        makeJob({ id: 'gen_2' }),
        makeJob({ id: 'gen_3', status: 'delivering' }),
      ])

      await service.onModuleInit()

      expect(repo.listByStatus).toHaveBeenCalledWith([
        'submitted',
        'delivering',
      ])
      expect(log).toHaveBeenCalledWith(
        { submitted: 2, delivering: 1 },
        'Generation jobs in flight',
      )
      expect(muapi.getResult).not.toHaveBeenCalled()
    })

    it('does nothing when MuAPI is not configured', async () => {
      muapi.configured = false
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      await service.onModuleInit()

      expect(repo.listByStatus).not.toHaveBeenCalled()
    })

    it('polls rows found submitted at startup on the first tick', async () => {
      const orphan = makeJob({
        id: 'gen_old',
        submittedAt: at(-90_000),
        nextPollAt: at(-60_000),
        pollCount: 12,
      })
      repo.listByStatus.mockResolvedValue([orphan])
      repo.listDuePolls.mockResolvedValue([orphan])
      muapi.getResult.mockResolvedValue(result('completed'))
      jest.spyOn(Logger.prototype, 'log').mockImplementation()

      await service.onModuleInit()
      expect(service.running).toBe(false)
      await tick()

      expect(service.running).toBe(true)
      expect(repo.listDuePolls).toHaveBeenCalledWith(T0, 10)
      expect(muapi.getResult).toHaveBeenCalledWith('m1')
      expect(repo.transition).toHaveBeenCalledWith('gen_old', 'submitted', {
        status: 'delivering',
      })
    })

    it('survives a failing repository at startup', async () => {
      repo.listByStatus.mockRejectedValue(new Error('db down'))
      jest.spyOn(Logger.prototype, 'error').mockImplementation()

      await expect(service.onModuleInit()).resolves.toBeUndefined()
    })
  })
})
