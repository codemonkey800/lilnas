import { Inject, Injectable, Optional } from '@nestjs/common'

import { GenerationJobsRepository } from 'src/generation/jobs/generation-jobs.repository'
import { formatUsd, roundUsd } from 'src/generation/money'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'

export type Refusal =
  | 'not_configured'
  | 'disabled'
  | 'not_allowed'
  | 'user_concurrency'
  | 'total_concurrency'
  | 'daily_cap'
  | 'estimate_failed'

export type GuardDecision =
  | { action: 'run'; costUsd: number }
  // note: why it asks, e.g. the length could not be read
  | { action: 'confirm'; costUsd: number; note?: string }
  // message is ready for Discord
  | { action: 'refuse'; reason: Refusal; message: string }

export type GuardRefusal = Extract<GuardDecision, { action: 'refuse' }>

export interface Price {
  costUsd: number
  perSecondUsd?: number
  lengthUnknown: boolean
  note?: string
}

export interface PriceOptions {
  /** Seconds, 'unknown', or undefined when there is no source video. */
  sourceVideoSec?: number | 'unknown'
  /** The maximum of the model's own `duration` field, when it has one. */
  maxDuration?: number
}

export interface DecideArgs {
  userId: string
  /** May be the sum of a chain. */
  costUsd: number
  lengthUnknown: boolean
  note?: string
  /** True once the user has said yes. */
  confirmed: boolean
}

/** Seconds a video of unreadable length is priced at. */
export const UNKNOWN_VIDEO_SECONDS = 60

/** The two lengths probed to see whether a model bills per second. */
const PROBE_SHORT_SEC = 5
const PROBE_LONG_SEC = 10

const DAY_MS = 24 * 60 * 60 * 1000

export interface GenerationGuardOptions {
  /** Milliseconds since the epoch; tests pass a fake clock. */
  now?: () => number
}

export const GENERATION_GUARD_OPTIONS = 'GENERATION_GUARD_OPTIONS'

const REFUSAL_MESSAGES = {
  not_configured: "image and video generation isn't set up yet.",
  disabled: 'image and video generation is switched off right now.',
  not_allowed:
    "you can't use image and video generation yet. ask the owner to let you in.",
  total_concurrency:
    "i'm busy with other generations right now. try again in a few minutes.",
} as const

function refuse(reason: Refusal, message: string): GuardRefusal {
  return { action: 'refuse', reason, message }
}

function jobsWord(n: number): string {
  return n === 1 ? 'job' : 'jobs'
}

/**
 * The only gate between a request and a paid MuAPI call: configured, switched
 * on, on the allowlist, within the concurrency limits, under the 24-hour cap,
 * and either cheap enough to run or confirmed by the user. An owner skips the
 * concurrency limits and the cap, but is still asked about the price.
 */
@Injectable()
export class GenerationGuardService {
  private readonly now: () => number

  constructor(
    private readonly client: MuapiClient,
    private readonly jobs: GenerationJobsRepository,
    private readonly settings: GenerationSettingsService,
    @Optional()
    @Inject(GENERATION_GUARD_OPTIONS)
    options?: GenerationGuardOptions,
  ) {
    this.now = options?.now ?? Date.now
  }

  /** Before any work: configured, enabled, allowlist, concurrency. Null means go on. */
  async precheck(userId: string): Promise<GuardRefusal | null> {
    if (!this.client.configured) {
      return refuse('not_configured', REFUSAL_MESSAGES.not_configured)
    }

    const settings = await this.settings.get()
    const refusal = await this.checkAccess(userId, settings.enabled)
    if (refusal) return refusal
    if (this.settings.isOwner(userId)) return null

    const userActive = await this.jobs.countActive(userId)
    if (userActive >= settings.maxConcurrentPerUser) {
      return refuse(
        'user_concurrency',
        `you already have ${userActive} ${jobsWord(userActive)} running. wait for one to finish, then try again.`,
      )
    }

    const totalActive = await this.jobs.countActive()
    if (totalActive >= settings.maxConcurrentTotal) {
      return refuse('total_concurrency', REFUSAL_MESSAGES.total_concurrency)
    }

    return null
  }

  /**
   * Price of one request body. MuAPI's estimate does not read a video's
   * length from its link (it prices 5 seconds) but it does use a `duration`
   * in the body, so the length is passed that way, in a copy: the caller's
   * `body` is never changed.
   */
  async price(
    model: string,
    body: Record<string, unknown>,
    opts: PriceOptions = {},
  ): Promise<Price> {
    const { sourceVideoSec, maxDuration } = opts
    const clamp = (seconds: number) =>
      maxDuration === undefined ? seconds : Math.min(seconds, maxDuration)
    const estimate = async (extra?: Record<string, unknown>) =>
      roundUsd(
        (await this.client.estimateCost(model, { ...body, ...extra })).costUsd,
      )

    // the body's own positive duration is what gets billed: leave it
    if (sourceVideoSec === undefined || hasPositiveDuration(body)) {
      return { costUsd: await estimate(), lengthUnknown: false }
    }

    if (sourceVideoSec !== 'unknown') {
      const seconds = clamp(Math.max(1, Math.ceil(sourceVideoSec)))
      return {
        costUsd: await estimate({ duration: seconds }),
        lengthUnknown: false,
      }
    }

    const short = await estimate({ duration: PROBE_SHORT_SEC })
    const long = await estimate({ duration: PROBE_LONG_SEC })
    if (short === long) return { costUsd: short, lengthUnknown: false }

    const seconds = clamp(UNKNOWN_VIDEO_SECONDS)
    const costUsd =
      seconds === PROBE_SHORT_SEC
        ? short
        : seconds === PROBE_LONG_SEC
          ? long
          : await estimate({ duration: seconds })

    return {
      costUsd,
      perSecondUsd: roundUsd(
        (long - short) / (PROBE_LONG_SEC - PROBE_SHORT_SEC),
      ),
      lengthUnknown: true,
      note: `i couldn't read how long that video is. it's billed per second, so ${seconds} seconds would cost ${formatUsd(costUsd)}.`,
    }
  }

  /** After pricing: allowlist, the 24-hour cap, then whether to ask first. */
  async decide(args: DecideArgs): Promise<GuardDecision> {
    const { userId, costUsd, lengthUnknown, note, confirmed } = args
    const settings = await this.settings.get()

    const refusal = await this.checkAccess(userId, settings.enabled)
    if (refusal) return refusal

    if (!this.settings.isOwner(userId)) {
      const since = new Date(this.now() - DAY_MS)
      const spent = roundUsd(await this.jobs.spentSince(userId, since))
      if (roundUsd(spent + costUsd) > settings.dailyCapUsd) {
        const left = Math.max(0, roundUsd(settings.dailyCapUsd - spent))
        return refuse(
          'daily_cap',
          `that would take you over today's ${formatUsd(settings.dailyCapUsd)} limit (${formatUsd(spent)} used). you have ${formatUsd(left)} left.`,
        )
      }
    }

    if (!confirmed && (lengthUnknown || costUsd >= settings.autoRunMaxUsd)) {
      return note
        ? { action: 'confirm', costUsd, note }
        : { action: 'confirm', costUsd }
    }

    return { action: 'run', costUsd }
  }

  private async checkAccess(
    userId: string,
    enabled: boolean,
  ): Promise<GuardRefusal | null> {
    if (!enabled) return refuse('disabled', REFUSAL_MESSAGES.disabled)
    if (!(await this.settings.isAllowed(userId))) {
      return refuse('not_allowed', REFUSAL_MESSAGES.not_allowed)
    }
    return null
  }
}

function hasPositiveDuration(body: Record<string, unknown>): boolean {
  const { duration } = body
  if (typeof duration === 'number') return duration > 0
  if (typeof duration === 'string') return Number(duration) > 0
  return false
}
