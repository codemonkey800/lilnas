import {
  GenerationGuardService,
  UNKNOWN_VIDEO_SECONDS,
} from 'src/generation/guard/generation-guard.service'
import { GenerationJobsRepository } from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import {
  DEFAULT_GENERATION_SETTINGS,
  GenerationSettings,
  GenerationSettingsService,
} from 'src/generation/settings/generation-settings.service'

const USER = '111111111111111111'
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0)

interface Setup {
  guard: GenerationGuardService
  estimateCost: jest.Mock
  countActive: jest.Mock
  spentSince: jest.Mock
  isAllowed: jest.Mock
  isOwner: jest.Mock
  settings: GenerationSettings
}

function setup(
  overrides: Partial<GenerationSettings> = {},
  opts: { configured?: boolean } = {},
): Setup {
  const settings: GenerationSettings = {
    ...DEFAULT_GENERATION_SETTINGS,
    allowedUserIds: [USER],
    autoRunMaxUsd: 0.25,
    dailyCapUsd: 10,
    maxConcurrentPerUser: 2,
    maxConcurrentTotal: 4,
    ...overrides,
  }
  const estimateCost = jest.fn()
  const countActive = jest.fn().mockResolvedValue(0)
  const spentSince = jest.fn().mockResolvedValue(0)
  const isAllowed = jest.fn().mockResolvedValue(true)
  const isOwner = jest.fn().mockReturnValue(false)

  const client = {
    configured: opts.configured ?? true,
    estimateCost,
  } as unknown as MuapiClient
  const jobs = {
    countActive,
    spentSince,
  } as unknown as GenerationJobsRepository
  const settingsService = {
    get: jest.fn().mockImplementation(async () => settings),
    isAllowed,
    isOwner,
  } as unknown as GenerationSettingsService

  const guard = new GenerationGuardService(client, jobs, settingsService, {
    now: () => NOW,
  })

  return {
    guard,
    estimateCost,
    countActive,
    spentSince,
    isAllowed,
    isOwner,
    settings,
  }
}

function estimate(costUsd: number) {
  return { costUsd, dynamicPricing: false }
}

const DECIDE = { userId: USER, lengthUnknown: false, confirmed: false }

describe('GenerationGuardService', () => {
  describe('precheck', () => {
    it('lets a configured, enabled, allowed user with room go on', async () => {
      const { guard } = setup()
      await expect(guard.precheck(USER)).resolves.toBeNull()
    })

    it('refuses when the client has no key', async () => {
      const { guard } = setup({}, { configured: false })
      await expect(guard.precheck(USER)).resolves.toMatchObject({
        action: 'refuse',
        reason: 'not_configured',
      })
    })

    it('refuses when generation is disabled', async () => {
      const { guard } = setup({ enabled: false })
      await expect(guard.precheck(USER)).resolves.toMatchObject({
        reason: 'disabled',
      })
    })

    it('refuses a user who is not allowed, without naming anyone', async () => {
      const { guard, isAllowed } = setup({
        allowedUserIds: ['222222222222222222'],
      })
      isAllowed.mockResolvedValue(false)
      const refusal = await guard.precheck(USER)
      expect(refusal).toMatchObject({ reason: 'not_allowed' })
      expect(refusal?.message).not.toContain('222222222222222222')
    })

    it('refuses at the per-user concurrency limit', async () => {
      const { guard, countActive } = setup({ maxConcurrentPerUser: 2 })
      countActive.mockImplementation(async (id?: string) => (id ? 2 : 2))
      const refusal = await guard.precheck(USER)
      expect(refusal).toMatchObject({ reason: 'user_concurrency' })
      expect(countActive).toHaveBeenCalledWith(USER)
    })

    it('goes on one under the per-user limit', async () => {
      const { guard, countActive } = setup({ maxConcurrentPerUser: 2 })
      countActive.mockImplementation(async (id?: string) => (id ? 1 : 1))
      await expect(guard.precheck(USER)).resolves.toBeNull()
    })

    it('refuses at the total concurrency limit', async () => {
      const { guard, countActive } = setup({ maxConcurrentTotal: 4 })
      countActive.mockImplementation(async (id?: string) => (id ? 0 : 4))
      await expect(guard.precheck(USER)).resolves.toMatchObject({
        reason: 'total_concurrency',
      })
    })

    it('goes on one under the total limit', async () => {
      const { guard, countActive } = setup({ maxConcurrentTotal: 4 })
      countActive.mockImplementation(async (id?: string) => (id ? 0 : 3))
      await expect(guard.precheck(USER)).resolves.toBeNull()
    })

    it('lets an owner go on past both concurrency limits', async () => {
      const { guard, countActive, isOwner } = setup()
      isOwner.mockReturnValue(true)
      countActive.mockResolvedValue(99)
      await expect(guard.precheck(USER)).resolves.toBeNull()
    })

    it('still refuses an owner when generation is disabled', async () => {
      const { guard, isOwner } = setup({ enabled: false })
      isOwner.mockReturnValue(true)
      await expect(guard.precheck(USER)).resolves.toMatchObject({
        reason: 'disabled',
      })
    })

    describe('precedence', () => {
      it('not_configured beats everything else', async () => {
        const { guard, countActive, isAllowed } = setup(
          { enabled: false },
          { configured: false },
        )
        isAllowed.mockResolvedValue(false)
        countActive.mockResolvedValue(99)
        await expect(guard.precheck(USER)).resolves.toMatchObject({
          reason: 'not_configured',
        })
      })

      it('disabled beats not_allowed and concurrency', async () => {
        const { guard, countActive, isAllowed } = setup({ enabled: false })
        isAllowed.mockResolvedValue(false)
        countActive.mockResolvedValue(99)
        await expect(guard.precheck(USER)).resolves.toMatchObject({
          reason: 'disabled',
        })
      })

      it('not_allowed beats concurrency', async () => {
        const { guard, countActive, isAllowed } = setup()
        isAllowed.mockResolvedValue(false)
        countActive.mockResolvedValue(99)
        await expect(guard.precheck(USER)).resolves.toMatchObject({
          reason: 'not_allowed',
        })
      })

      it('user_concurrency beats total_concurrency', async () => {
        const { guard, countActive } = setup()
        countActive.mockResolvedValue(99)
        await expect(guard.precheck(USER)).resolves.toMatchObject({
          reason: 'user_concurrency',
        })
      })
    })
  })

  describe('price', () => {
    it('estimates the body as it is when there is no source video', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(0.003))
      const body = { prompt: 'a cat' }

      await expect(guard.price('flux-schnell', body, {})).resolves.toEqual({
        costUsd: 0.003,
        lengthUnknown: false,
      })
      expect(estimateCost).toHaveBeenCalledTimes(1)
      expect(estimateCost).toHaveBeenCalledWith('flux-schnell', {
        prompt: 'a cat',
      })
    })

    it('sets duration to the length rounded up for a known length', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(4.5))
      const body = { video_url: 'https://x/v.mp4' }

      const price = await guard.price('happywan-prime-video-edit', body, {
        sourceVideoSec: 29.2,
      })

      expect(price).toEqual({ costUsd: 4.5, lengthUnknown: false })
      expect(estimateCost).toHaveBeenCalledTimes(1)
      expect(estimateCost).toHaveBeenCalledWith('happywan-prime-video-edit', {
        video_url: 'https://x/v.mp4',
        duration: 30,
      })
    })

    it('does not round a whole number of seconds up', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(1))
      await guard.price('m', {}, { sourceVideoSec: 30 })
      expect(estimateCost).toHaveBeenCalledWith('m', { duration: 30 })
    })

    it('never changes the body the caller passed', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(1))
      const known = { prompt: 'p' }
      await guard.price('m', known, { sourceVideoSec: 12 })
      expect(known).toEqual({ prompt: 'p' })

      estimateCost.mockResolvedValueOnce(estimate(0.75))
      estimateCost.mockResolvedValueOnce(estimate(1.5))
      estimateCost.mockResolvedValueOnce(estimate(9))
      const unknown = { prompt: 'p' }
      await guard.price('m', unknown, { sourceVideoSec: 'unknown' })
      expect(unknown).toEqual({ prompt: 'p' })
      expect(Object.keys(unknown)).toEqual(['prompt'])
    })

    it('clamps the length to maxDuration', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(2))
      await guard.price('m', {}, { sourceVideoSec: 45.5, maxDuration: 15 })
      expect(estimateCost).toHaveBeenCalledWith('m', { duration: 15 })
    })

    it('leaves a length under maxDuration alone', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(2))
      await guard.price('m', {}, { sourceVideoSec: 8, maxDuration: 15 })
      expect(estimateCost).toHaveBeenCalledWith('m', { duration: 8 })
    })

    it('leaves a positive duration the body already holds', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(1.2))
      await guard.price(
        'm',
        { duration: 8 },
        { sourceVideoSec: 30, maxDuration: 15 },
      )
      expect(estimateCost).toHaveBeenCalledTimes(1)
      expect(estimateCost).toHaveBeenCalledWith('m', { duration: 8 })
    })

    it('replaces a body duration of 0 with the length', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(1))
      await guard.price('m', { duration: 0 }, { sourceVideoSec: 7 })
      expect(estimateCost).toHaveBeenCalledWith('m', { duration: 7 })
    })

    it('uses one price when an unknown length does not change the estimate', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(0.4))

      const price = await guard.price(
        'm',
        { prompt: 'p' },
        { sourceVideoSec: 'unknown' },
      )

      expect(price).toEqual({ costUsd: 0.4, lengthUnknown: false })
      expect(estimateCost).toHaveBeenCalledTimes(2)
      expect(estimateCost).toHaveBeenNthCalledWith(1, 'm', {
        prompt: 'p',
        duration: 5,
      })
      expect(estimateCost).toHaveBeenNthCalledWith(2, 'm', {
        prompt: 'p',
        duration: 10,
      })
    })

    it('prices per second at 60 seconds when an unknown length changes the estimate', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockImplementation(
        async (_m: string, body: { duration: number }) =>
          estimate(body.duration * 0.15),
      )

      const price = await guard.price('m', {}, { sourceVideoSec: 'unknown' })

      expect(estimateCost).toHaveBeenCalledTimes(3)
      expect(estimateCost).toHaveBeenNthCalledWith(3, 'm', {
        duration: UNKNOWN_VIDEO_SECONDS,
      })
      expect(price).toMatchObject({
        costUsd: 9,
        perSecondUsd: 0.15,
        lengthUnknown: true,
      })
      expect(price.note).toContain("couldn't read")
      expect(price.note).toContain('60 seconds')
      expect(price.note).toContain('$9.00')
    })

    it('clamps the unknown-length price to maxDuration', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockImplementation(
        async (_m: string, body: { duration: number }) =>
          estimate(body.duration * 0.1),
      )

      const price = await guard.price(
        'm',
        {},
        { sourceVideoSec: 'unknown', maxDuration: 20 },
      )

      expect(estimateCost).toHaveBeenNthCalledWith(3, 'm', { duration: 20 })
      expect(price.costUsd).toBe(2)
      expect(price.lengthUnknown).toBe(true)
      expect(price.note).toContain('20 seconds')
    })

    it('reuses a probe when maxDuration clamps to it', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockImplementation(
        async (_m: string, body: { duration: number }) =>
          estimate(body.duration * 0.1),
      )

      const price = await guard.price(
        'm',
        {},
        { sourceVideoSec: 'unknown', maxDuration: 10 },
      )

      expect(estimateCost).toHaveBeenCalledTimes(2)
      expect(price.costUsd).toBe(1)
    })

    it('leaves a positive body duration alone even when the length is unknown', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValue(estimate(1.5))

      const price = await guard.price(
        'm',
        { duration: 6 },
        { sourceVideoSec: 'unknown' },
      )

      expect(price).toEqual({ costUsd: 1.5, lengthUnknown: false })
      expect(estimateCost).toHaveBeenCalledTimes(1)
      expect(estimateCost).toHaveBeenCalledWith('m', { duration: 6 })
    })

    it('throws when the estimate fails', async () => {
      const { guard, estimateCost } = setup()
      const error = new MuapiError('cost failed', {
        status: 400,
        code: 'COST_CALC_FAILED',
      })
      estimateCost.mockRejectedValue(error)

      await expect(guard.price('m', {}, {})).rejects.toBe(error)
      await expect(
        guard.price('m', {}, { sourceVideoSec: 'unknown' }),
      ).rejects.toBe(error)
    })

    it('throws when one of the unknown-length estimates fails', async () => {
      const { guard, estimateCost } = setup()
      estimateCost.mockResolvedValueOnce(estimate(1))
      estimateCost.mockRejectedValueOnce(
        new MuapiError('boom', { status: 500 }),
      )
      await expect(
        guard.price('m', {}, { sourceVideoSec: 'unknown' }),
      ).rejects.toBeInstanceOf(MuapiError)
    })
  })

  describe('decide', () => {
    it('runs a cheap, known, affordable job', async () => {
      const { guard } = setup()
      await expect(guard.decide({ ...DECIDE, costUsd: 0.01 })).resolves.toEqual(
        {
          action: 'run',
          costUsd: 0.01,
        },
      )
    })

    it('refuses when generation is disabled', async () => {
      const { guard } = setup({ enabled: false })
      await expect(
        guard.decide({ ...DECIDE, costUsd: 0.01 }),
      ).resolves.toMatchObject({
        reason: 'disabled',
      })
    })

    it('refuses a user who is no longer allowed', async () => {
      const { guard, isAllowed } = setup()
      isAllowed.mockResolvedValue(false)
      await expect(
        guard.decide({ ...DECIDE, costUsd: 0.01 }),
      ).resolves.toMatchObject({
        reason: 'not_allowed',
      })
    })

    it('runs an owner’s cheap job however much they have spent', async () => {
      const { guard, spentSince, isOwner } = setup({ dailyCapUsd: 0 })
      isOwner.mockReturnValue(true)
      spentSince.mockResolvedValue(100)
      await expect(guard.decide({ ...DECIDE, costUsd: 0.01 })).resolves.toEqual(
        { action: 'run', costUsd: 0.01 },
      )
    })

    it('still asks an owner about an expensive job over the cap', async () => {
      const { guard, isOwner } = setup({ dailyCapUsd: 10 })
      isOwner.mockReturnValue(true)
      await expect(guard.decide({ ...DECIDE, costUsd: 50 })).resolves.toEqual({
        action: 'confirm',
        costUsd: 50,
      })
    })

    it('checks disabled and not_allowed before the cap', async () => {
      const { guard, isAllowed, spentSince } = setup({ enabled: false })
      isAllowed.mockResolvedValue(false)
      spentSince.mockResolvedValue(100)
      await expect(
        guard.decide({ ...DECIDE, costUsd: 50 }),
      ).resolves.toMatchObject({
        reason: 'disabled',
      })
    })

    it('checks the cap before asking', async () => {
      const { guard, spentSince } = setup()
      spentSince.mockResolvedValue(9.9)
      await expect(
        guard.decide({ ...DECIDE, costUsd: 5, lengthUnknown: true }),
      ).resolves.toMatchObject({ reason: 'daily_cap' })
    })

    it('asks spentSince about the last 24 hours rolling from now', async () => {
      const { guard, spentSince } = setup()
      await guard.decide({ ...DECIDE, costUsd: 0.01 })
      expect(spentSince).toHaveBeenCalledWith(
        USER,
        new Date(NOW - 24 * 60 * 60 * 1000),
      )
    })

    describe('daily cap', () => {
      it('refuses with what is left, over the limit', async () => {
        const { guard, spentSince } = setup()
        spentSince.mockResolvedValue(7.4)
        const decision = await guard.decide({
          ...DECIDE,
          costUsd: 3,
          confirmed: true,
        })
        expect(decision).toEqual({
          action: 'refuse',
          reason: 'daily_cap',
          message:
            "that would take you over today's $10.00 limit ($7.40 used). you have $2.60 left.",
        })
      })

      it('refuses just over the limit', async () => {
        const { guard, spentSince } = setup()
        spentSince.mockResolvedValue(9)
        await expect(
          guard.decide({ ...DECIDE, costUsd: 1.0001, confirmed: true }),
        ).resolves.toMatchObject({ reason: 'daily_cap' })
      })

      it('allows landing exactly on the limit', async () => {
        const { guard, spentSince } = setup()
        spentSince.mockResolvedValue(9)
        await expect(
          guard.decide({ ...DECIDE, costUsd: 1, confirmed: true }),
        ).resolves.toEqual({ action: 'run', costUsd: 1 })
      })

      it('allows just under the limit', async () => {
        const { guard, spentSince } = setup()
        spentSince.mockResolvedValue(9)
        await expect(
          guard.decide({ ...DECIDE, costUsd: 0.9999, confirmed: true }),
        ).resolves.toEqual({ action: 'run', costUsd: 0.9999 })
      })

      it('says $0 left when the limit is already spent', async () => {
        const { guard, spentSince } = setup()
        spentSince.mockResolvedValue(12)
        const decision = await guard.decide({ ...DECIDE, costUsd: 0.01 })
        expect(decision).toMatchObject({ reason: 'daily_cap' })
        expect(decision.action === 'refuse' && decision.message).toContain(
          'you have $0 left',
        )
      })

      it('is not skipped by confirmed', async () => {
        const { guard, spentSince } = setup()
        spentSince.mockResolvedValue(10)
        await expect(
          guard.decide({ ...DECIDE, costUsd: 0.01, confirmed: true }),
        ).resolves.toMatchObject({ reason: 'daily_cap' })
      })
    })

    describe('confirmation threshold', () => {
      it('runs just under autoRunMaxUsd', async () => {
        const { guard } = setup({ autoRunMaxUsd: 0.25 })
        await expect(
          guard.decide({ ...DECIDE, costUsd: 0.2499 }),
        ).resolves.toEqual({
          action: 'run',
          costUsd: 0.2499,
        })
      })

      it('asks at exactly autoRunMaxUsd', async () => {
        const { guard } = setup({ autoRunMaxUsd: 0.25 })
        await expect(
          guard.decide({ ...DECIDE, costUsd: 0.25 }),
        ).resolves.toEqual({
          action: 'confirm',
          costUsd: 0.25,
        })
      })

      it('asks over autoRunMaxUsd', async () => {
        const { guard } = setup({ autoRunMaxUsd: 0.25 })
        await expect(
          guard.decide({ ...DECIDE, costUsd: 0.26 }),
        ).resolves.toEqual({
          action: 'confirm',
          costUsd: 0.26,
        })
      })

      it('runs a cost of 0', async () => {
        const { guard } = setup({ autoRunMaxUsd: 0.25 })
        await expect(guard.decide({ ...DECIDE, costUsd: 0 })).resolves.toEqual({
          action: 'run',
          costUsd: 0,
        })
      })

      it('asks even for a cost of 0 when autoRunMaxUsd is 0', async () => {
        const { guard } = setup({ autoRunMaxUsd: 0 })
        await expect(
          guard.decide({ ...DECIDE, costUsd: 0 }),
        ).resolves.toMatchObject({
          action: 'confirm',
        })
      })

      it('runs an over-threshold cost once confirmed', async () => {
        const { guard } = setup({ autoRunMaxUsd: 0.25 })
        await expect(
          guard.decide({ ...DECIDE, costUsd: 3, confirmed: true }),
        ).resolves.toEqual({ action: 'run', costUsd: 3 })
      })

      it('always asks when the length is unknown, even for a cheap job', async () => {
        const { guard } = setup({ autoRunMaxUsd: 5 })
        await expect(
          guard.decide({ ...DECIDE, costUsd: 0.01, lengthUnknown: true }),
        ).resolves.toEqual({ action: 'confirm', costUsd: 0.01 })
      })

      it('passes the note along when it asks', async () => {
        const { guard } = setup()
        await expect(
          guard.decide({
            ...DECIDE,
            costUsd: 1,
            lengthUnknown: true,
            note: 'length unreadable',
          }),
        ).resolves.toEqual({
          action: 'confirm',
          costUsd: 1,
          note: 'length unreadable',
        })
      })

      it('runs an unknown-length job once confirmed', async () => {
        const { guard } = setup()
        await expect(
          guard.decide({
            ...DECIDE,
            costUsd: 1,
            lengthUnknown: true,
            confirmed: true,
          }),
        ).resolves.toEqual({ action: 'run', costUsd: 1 })
      })
    })
  })
})
