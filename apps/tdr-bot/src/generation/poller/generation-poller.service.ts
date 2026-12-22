import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { Interval } from '@nestjs/schedule'
import { Client } from 'discord.js'

import { GenerationDeliveryService } from 'src/generation/delivery/generation-delivery.service'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import { MuapiResult } from 'src/generation/muapi/muapi.schemas'
import { tagged } from 'src/generation/voice/voice'

/** A job still waiting on MuAPI after this long is failed. */
export const JOB_TIMEOUT_MS = 2 * 60 * 60 * 1000
/** An awaiting_confirmation job older than this expires. */
export const CONFIRMATION_TTL_MS = 30 * 60 * 1000

const TICK_MS = 1000
const DUE_BATCH_SIZE = 10
/** The least time between two calls to MuAPI. */
const POLL_SPACING_MS = 250
/** The least time between two delivery retries of one job. */
const DELIVERY_RETRY_MS = 30 * 1000
const EXPIRE_EVERY_MS = 60 * 1000
const FIRST_PAUSE_MS = 5 * 1000
const MAX_PAUSE_MS = 5 * 60 * 1000

const TIMEOUT_ERROR = 'timed out waiting for MuAPI'

/** Delay until the next poll of a job submitted `ageMs` ago. */
export function nextPollDelayMs(ageMs: number): number {
  if (ageMs < 30 * 1000) return 3 * 1000
  if (ageMs < 5 * 60 * 1000) return 10 * 1000
  return 30 * 1000
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isTerminal(result: MuapiResult): boolean {
  return (
    result.status === 'completed' ||
    result.status === 'failed' ||
    result.status === 'cancelled'
  )
}

/**
 * One loop that polls every submitted job, hands finished ones to
 * {@link GenerationDeliveryService}, and retries stuck deliveries. All its
 * state lives in `generation_jobs` (`nextPollAt`, `pollCount`, `status`), so a
 * restart picks up where it left off; the only in-memory state is the
 * rate-limit pause and the retry bookkeeping.
 */
@Injectable()
export class GenerationPollerService implements OnModuleInit {
  private readonly logger = new Logger(GenerationPollerService.name)
  private ticking = false
  private started = false

  /** No polling before this time (ms since the epoch); set by a 429. */
  private pausedUntil = 0
  /** The last pause length, doubled by the next 429 without Retry-After. */
  private lastPauseMs = 0

  private lastPollAt = 0
  private lastExpireAt = 0

  /** Jobs whose delivery is running in this process. */
  private readonly deliveringNow = new Set<string>()
  /** When each 'delivering' job was last fetched from MuAPI for a retry. */
  private readonly lastDeliveryAt = new Map<string, number>()

  constructor(
    private readonly jobs: GenerationJobsRepository,
    private readonly muapi: MuapiClient,
    private readonly delivery: GenerationDeliveryService,
    private readonly client: Client,
  ) {}

  /** True once the loop has run; for the health endpoint. */
  get running(): boolean {
    return this.started
  }

  async onModuleInit(): Promise<void> {
    if (!this.muapi.configured) {
      this.logger.warn('MuAPI is not configured; generation polling is off')
      return
    }

    try {
      const inFlight = await this.jobs.listByStatus(['submitted', 'delivering'])
      this.logger.log(
        {
          submitted: inFlight.filter(job => job.status === 'submitted').length,
          delivering: inFlight.filter(job => job.status === 'delivering')
            .length,
        },
        'Generation jobs in flight',
      )
    } catch (err) {
      this.logger.error({ err }, 'Could not count generation jobs in flight')
    }
  }

  @Interval(TICK_MS)
  async tick(now: Date = new Date()): Promise<void> {
    if (this.ticking || !this.client.isReady() || !this.muapi.configured) return
    this.ticking = true
    this.started = true
    try {
      if (this.isPaused(now)) return

      await this.expireConfirmations(now)
      await this.pollDue(now)
      await this.retryDelivering(now)
    } catch (err) {
      this.logger.error({ err }, 'Generation poll tick failed')
    } finally {
      this.ticking = false
    }
  }

  private isPaused(now: Date): boolean {
    return now.getTime() < this.pausedUntil
  }

  private async expireConfirmations(now: Date): Promise<void> {
    if (now.getTime() - this.lastExpireAt < EXPIRE_EVERY_MS) return
    this.lastExpireAt = now.getTime()

    try {
      const expired = await this.jobs.expireStaleConfirmations(
        new Date(now.getTime() - CONFIRMATION_TTL_MS),
      )
      if (expired > 0) {
        this.logger.log({ expired }, 'Expired stale generation confirmations')
      }
    } catch (err) {
      this.logger.error({ err }, 'Failed to expire stale confirmations')
    }
  }

  private async pollDue(now: Date): Promise<void> {
    const due = await this.jobs.listDuePolls(now, DUE_BATCH_SIZE)

    for (const job of due) {
      if (this.isPaused(now)) return
      try {
        await this.pollJob(job, now)
      } catch (err) {
        this.logger.error({ err, jobId: job.id }, 'Polling a job failed')
      }
    }
  }

  private async pollJob(job: GenerationJob, now: Date): Promise<void> {
    const ageMs = now.getTime() - (job.submittedAt ?? job.createdAt).getTime()

    if (ageMs > JOB_TIMEOUT_MS) {
      await this.timeOut(job, 'submitted')
      return
    }
    if (!job.muapiRequestId) {
      const failed = await this.jobs.transition(job.id, 'submitted', {
        status: 'failed',
        error:
          'lost while it was being sent to MuAPI; it may have run and been charged',
      })
      if (!failed) return

      // The bot went down after sending the request and before hearing back,
      // so MuAPI may have received it and run it. It has no idempotency key
      // and no lookup without a request id, so the bot cannot tell, and it
      // does not resend: that could be charged twice. The notice and the row
      // therefore say "may have charged", never "nothing was charged". This
      // is a restart's expected aftermath and the user is told, so it is a
      // warning rather than an error.
      this.logger.warn({ jobId: job.id }, 'Submitted job has no request id')
      try {
        await this.delivery.notify(failed, {
          operation: 'generation.lost',
          text: "i lost that one while it was being sent to MuAPI, so i can't tell if it started. MuAPI may still have charged for it. ask again if you still want it.",
          context: tagged('user_text', job.promptSummary ?? ''),
          require: ['may still have charged'],
        })
      } catch (err) {
        this.logger.warn({ err, jobId: job.id }, 'Could not tell the user')
      }
      return
    }

    const result = await this.fetchResult(job.id, job.muapiRequestId, now)
    if (this.isPaused(now)) return

    if (!result) {
      // A failed poll never fails the job; look again after the usual delay.
      await this.schedule(job, now, ageMs, job.pollCount)
      return
    }

    if (!isTerminal(result)) {
      await this.schedule(job, now, ageMs, job.pollCount + 1)
      return
    }

    const delivering = await this.jobs.transition(job.id, 'submitted', {
      status: 'delivering',
    })
    if (!delivering) {
      this.logger.warn({ jobId: job.id }, 'Job left submitted before delivery')
      return
    }
    this.startDelivery(delivering, result, now)
  }

  private async schedule(
    job: GenerationJob,
    now: Date,
    ageMs: number,
    pollCount: number,
  ): Promise<void> {
    await this.jobs.transition(job.id, 'submitted', {
      nextPollAt: new Date(now.getTime() + nextPollDelayMs(ageMs)),
      pollCount,
    })
  }

  private async timeOut(
    job: GenerationJob,
    from: 'submitted' | 'delivering',
  ): Promise<void> {
    const failed = await this.jobs.transition(job.id, from, {
      status: 'failed',
      error: TIMEOUT_ERROR,
    })
    if (!failed) return

    this.logger.warn({ jobId: job.id }, 'Generation job timed out')
    try {
      await this.delivery.notify(failed, {
        operation: 'generation.timeout',
        text: 'i gave up waiting on that one after 2 hours. MuAPI may still have charged for it.',
        context: tagged('user_text', job.promptSummary ?? ''),
        require: ['may still have charged'],
      })
    } catch (err) {
      this.logger.warn({ err, jobId: job.id }, 'Could not tell the user')
    }
  }

  /** Re-runs delivery for 'delivering' rows nothing in this process is working on. */
  private async retryDelivering(now: Date): Promise<void> {
    if (this.isPaused(now)) return

    const rows = await this.jobs.listByStatus(['delivering'])
    const ids = new Set(rows.map(row => row.id))
    for (const id of this.lastDeliveryAt.keys()) {
      if (!ids.has(id)) this.lastDeliveryAt.delete(id)
    }

    for (const job of rows) {
      if (this.isPaused(now)) return
      if (this.deliveringNow.has(job.id) || !job.muapiRequestId) continue
      const last = this.lastDeliveryAt.get(job.id)
      if (last !== undefined && now.getTime() - last < DELIVERY_RETRY_MS) {
        continue
      }

      // Stamp every attempt, so a failing fetch is not repeated every tick.
      this.lastDeliveryAt.set(job.id, now.getTime())

      try {
        const result = await this.fetchResult(job.id, job.muapiRequestId, now)
        if (this.isPaused(now)) return
        if (!result || !isTerminal(result)) {
          const ageMs =
            now.getTime() - (job.submittedAt ?? job.createdAt).getTime()
          if (ageMs > JOB_TIMEOUT_MS) await this.timeOut(job, 'delivering')
          continue
        }
        this.startDelivery(job, result, now)
      } catch (err) {
        this.logger.error({ err, jobId: job.id }, 'Delivery retry failed')
      }
    }
  }

  /**
   * One spaced call to MuAPI. Null when it failed: a 429 also starts the
   * pause; anything else is only logged.
   */
  private async fetchResult(
    jobId: string,
    requestId: string,
    now: Date,
  ): Promise<MuapiResult | null> {
    const wait = this.lastPollAt + POLL_SPACING_MS - Date.now()
    if (wait > 0) await sleep(wait)
    this.lastPollAt = Date.now()

    try {
      const result = await this.muapi.getResult(requestId)
      this.lastPauseMs = 0
      return result
    } catch (err) {
      if (err instanceof MuapiError && err.status === 429) {
        this.pause(err.retryAfterMs, now)
      } else {
        this.logger.warn({ err, jobId }, 'MuAPI poll failed; will retry')
      }
      return null
    }
  }

  private pause(retryAfterMs: number | undefined, now: Date): void {
    const pauseMs =
      retryAfterMs !== undefined && retryAfterMs > 0
        ? retryAfterMs
        : this.lastPauseMs === 0
          ? FIRST_PAUSE_MS
          : Math.min(this.lastPauseMs * 2, MAX_PAUSE_MS)

    this.lastPauseMs = pauseMs
    this.pausedUntil = now.getTime() + pauseMs
    this.logger.warn({ pauseMs }, 'MuAPI rate limited; pausing polling')
  }

  /** Delivery can take minutes, so it runs beside the loop, not inside it. */
  private startDelivery(
    job: GenerationJob,
    result: MuapiResult,
    now: Date,
  ): void {
    this.deliveringNow.add(job.id)
    this.lastDeliveryAt.set(job.id, now.getTime())

    void this.delivery
      .deliver(job, result)
      .catch(err =>
        this.logger.error(
          { err, jobId: job.id },
          'Delivery failed; it will be retried',
        ),
      )
      .finally(() => this.deliveringNow.delete(job.id))
  }
}
