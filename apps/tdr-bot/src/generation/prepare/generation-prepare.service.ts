import { DownloadApiError, DownloadClient } from '@lilnas/utils/download/client'
import { DownloadJobStatus, isVideo } from '@lilnas/utils/download/types'
import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common'
import { Interval } from '@nestjs/schedule'
import { Client } from 'discord.js'
import { z } from 'zod'

import { GenerationDeliveryService } from 'src/generation/delivery/generation-delivery.service'
import { GenerationInput, JobStatus } from 'src/generation/generation.types'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import { formatUsd } from 'src/generation/money'
import {
  GenerationService,
  NOT_PREPARING,
  RequestResult,
} from 'src/generation/service/generation.service'
import { Notice } from 'src/generation/voice/generation-voice.service'
import { tagged } from 'src/generation/voice/voice'
import {
  formatChainNeedsConfirmation,
  formatChainSubmitted,
  formatNeedsConfirmation,
  formatSubmitted,
} from 'src/llm/skills/generation/format'
import { DownloadClientFactory } from 'src/media-operations/request-handling/download-client.factory'
import { DiscordIdentity } from 'src/media-operations/request-handling/types/request-context.type'

/** The longest one video may take to download. */
export const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000

const TICK_MS = 2000
/** How long a job whose preparation broke unexpectedly is left alone. */
const RETRY_AFTER_MS = 30 * 1000
const MAX_ERROR_LENGTH = 500

const ApiErrorBodySchema = z.object({ message: z.string() })

/** A download that ended without a video; the message is the error. */
class DownloadFailed extends Error {}

/** Writes a row's inputs back; null when it was cancelled meanwhile. */
type StoreInputs = (inputs: GenerationInput[]) => Promise<GenerationJob | null>

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

/** The error of a failed download call, with what the service said about it. */
function reasonOf(err: unknown): string {
  if (err instanceof DownloadApiError) {
    const body = ApiErrorBodySchema.safeParse(err.body)
    return body.success ? `${err.message}: ${body.data.message}` : err.message
  }
  return err instanceof Error ? err.message : String(err)
}

/** Why a result that started nothing did so, as one line for the user. */
function stoppedReason(
  result: Extract<
    RequestResult,
    { kind: 'refused' | 'incapable' | 'invalid' | 'error' }
  >,
): string {
  switch (result.kind) {
    case 'refused':
      return result.message
    case 'error':
      return `${stepPrefix(result)}${result.message}`
    case 'invalid':
      return `${stepPrefix(result)}${result.issues
        .map(issue => `${issue.field}: ${issue.message}`)
        .join('; ')}`
    case 'incapable': {
      const others = result.alternatives.map(model => model.name)
      return `${stepPrefix(result)}${[
        result.reasons.join('; '),
        others.length > 0 ? `these could: ${others.join(', ')}` : null,
      ]
        .filter(Boolean)
        .join('. ')}`
    }
  }
}

/** Which step of a chain could not be built; a failed submit says it itself. */
function stepPrefix(result: {
  step?: number
  laterStepsDropped?: boolean
}): string {
  return result.step === undefined || result.laterStepsDropped
    ? ''
    : `step ${result.step + 1}: `
}

/**
 * The background half of a request made with a link to a video page: fetches
 * the videos of each `preparing` job, and of every later step of its chain,
 * through the download service (which puts them on our public storage), has
 * {@link GenerationService.continuePrepared} price and run it, and tells the
 * user what happened.
 *
 * All its state is on the job rows (`downloadJobId` on the input), so a restart
 * picks the job up again.
 */
@Injectable()
export class GenerationPrepareService implements OnModuleDestroy {
  private readonly logger = new Logger(GenerationPrepareService.name)
  private readonly timeoutMs: number
  private ticking = false
  private stopping = false

  /** The jobs being prepared here; aborting one stops its download wait. */
  private readonly working = new Map<string, AbortController>()
  /** When a job that broke unexpectedly may be tried again. */
  private readonly retryAt = new Map<string, number>()

  constructor(
    private readonly jobs: GenerationJobsRepository,
    private readonly service: GenerationService,
    private readonly delivery: GenerationDeliveryService,
    private readonly downloads: DownloadClientFactory,
    private readonly client: Client,
    @Optional() options?: { timeoutMs?: number },
  ) {
    this.timeoutMs = options?.timeoutMs ?? DOWNLOAD_TIMEOUT_MS
  }

  /** A restart leaves the rows `preparing` and the downloads running. */
  onModuleDestroy(): void {
    this.stopping = true
    for (const controller of this.working.values()) controller.abort()
  }

  /**
   * Starts every `preparing` job not being worked on, including those left by
   * a restart, and stops waiting for any that is no longer `preparing` (the
   * user cancelled it). Does not wait for the jobs themselves.
   */
  @Interval(TICK_MS)
  async tick(): Promise<void> {
    if (this.ticking || this.stopping || !this.client.isReady()) return
    this.ticking = true
    try {
      const rows = await this.jobs.listByStatus(['preparing'])
      const preparing = new Set(rows.map(row => row.id))

      for (const [id, controller] of this.working) {
        if (!preparing.has(id)) controller.abort()
      }
      for (const id of this.retryAt.keys()) {
        if (!preparing.has(id)) this.retryAt.delete(id)
      }
      for (const row of rows) {
        if (this.working.has(row.id)) continue
        if ((this.retryAt.get(row.id) ?? 0) > Date.now()) continue
        this.start(row.id)
      }
    } catch (err) {
      this.logger.error({ err }, 'Generation prepare tick failed')
    } finally {
      this.ticking = false
    }
  }

  private start(jobId: string): void {
    const controller = new AbortController()
    this.working.set(jobId, controller)

    void this.prepare(jobId, controller.signal)
      .catch(err => this.broke(jobId, err))
      .finally(() => this.working.delete(jobId))
  }

  private async prepare(jobId: string, stop: AbortSignal): Promise<void> {
    // read again: the tick's list may be older than the last pass over the job
    const job = await this.jobs.findById(jobId)
    if (job?.status !== 'preparing') return

    const download = this.downloads.forDiscord(await this.identityOf(job))
    const rows = job.chainId ? await this.jobs.listChain(job.chainId) : [job]
    let note: string | undefined

    for (const row of rows) {
      // a chain's later steps wait behind its first, which is the one preparing
      const held: JobStatus = row.id === job.id ? 'preparing' : 'waiting'
      const store: StoreInputs = inputs =>
        this.jobs.transition(row.id, held, { inputs })
      let inputs = row.inputs

      for (const [index, input] of row.inputs.entries()) {
        if (input.kind !== 'page') continue

        const urls = await this.fetchVideo(
          job,
          download,
          inputs,
          index,
          store,
          stop,
        )
        if (!urls) return
        if (urls.length > 1) {
          note = `that link has ${urls.length} videos, so i used the first one.`
        }

        inputs = inputs.map((item, i) =>
          i === index ? { ...item, kind: 'video', url: urls[0] } : item,
        )
        if (!(await store(inputs))) return
      }
    }
    if (this.stopping) return

    await this.report(job, await this.service.continuePrepared(job.id), note)
  }

  /**
   * The video files of one page input, waiting on its download job (created
   * here unless an earlier run already did). Null when there is nothing more
   * to do: the download failed and the user was told, the job was cancelled,
   * or the bot is shutting down.
   */
  private async fetchVideo(
    job: GenerationJob,
    download: DownloadClient,
    inputs: GenerationInput[],
    index: number,
    store: StoreInputs,
    stop: AbortSignal,
  ): Promise<[string, ...string[]] | null> {
    const input = inputs[index]
    const timeout = AbortSignal.timeout(this.timeoutMs)
    let downloadJobId = input.downloadJobId

    // only the download calls are caught: the user is shown their errors
    if (!downloadJobId) {
      try {
        if (!input.url) throw new DownloadFailed('there is no link to fetch')
        downloadJobId = (await download.createJob({ url: input.url })).id
      } catch (err) {
        return this.downloadFailed(job, err)
      }
      inputs[index] = { ...input, downloadJobId }
      // cancelled while the download was being created
      if (!(await store(inputs))) {
        await this.cancelQuietly(download, job.id, downloadJobId)
        return null
      }
    }

    try {
      const finished = await download.waitForJob(downloadJobId, {
        signal: AbortSignal.any([stop, timeout]),
      })
      if (finished.status !== DownloadJobStatus.Completed) {
        throw new DownloadFailed(
          finished.error || `the download ended as ${finished.status}`,
        )
      }
      const urls = isVideo(finished.media)
        ? (finished.media.downloadUrls ?? [])
        : []
      const [first, ...rest] = urls
      if (!first) throw new DownloadFailed('the download produced no video')
      return [first, ...rest]
    } catch (err) {
      if (stop.aborted) {
        // cancelled by the user; on a shutdown the download carries on
        if (!this.stopping) {
          await this.cancelQuietly(download, job.id, downloadJobId)
        }
        return null
      }
      await this.cancelQuietly(download, job.id, downloadJobId)
      return this.downloadFailed(
        job,
        err,
        timeout.aborted
          ? `timed out after ${Math.round(this.timeoutMs / 1000)} seconds`
          : undefined,
      )
    }
  }

  /** Fails the job over its download and says so; `timedOut` replaces the error. */
  private async downloadFailed(
    job: GenerationJob,
    err: unknown,
    timedOut?: string,
  ): Promise<null> {
    const reason = timedOut ?? reasonOf(err)
    this.logger.warn(
      { err, jobId: job.id, reason },
      'could not download an input video',
    )
    await this.fail(job, reason, {
      operation: 'generation.downloadFailed',
      text: `${timedOut ? 'the video from that link took too long to download' : "i couldn't get the video from that link"}, so i didn't start anything. try attaching the video instead.`,
      require: [/attach/i],
      tail: `the error was: ${cut(reason, MAX_ERROR_LENGTH)}`,
    })
    return null
  }

  /** Tells the user how the priced job turned out. */
  private async report(
    job: GenerationJob,
    result: RequestResult,
    note?: string,
  ): Promise<void> {
    const noted = (text: string) => (note ? `${note} ${text}` : text)
    const require = note ? [/first/i] : []
    const context = tagged('user_text', job.promptSummary)

    switch (result.kind) {
      case 'submitted': {
        const { model, estimatedCostUsd } = result.job
        const { chain } = result
        await this.tell(result.job, {
          operation: 'generation.prepared',
          text: noted(
            `got the video. ${chain ? formatChainSubmitted(chain) : formatSubmitted(model, estimatedCostUsd)}`,
          ),
          context,
          require: [
            ...require,
            ...(chain
              ? chain.map(step => step.model)
              : [
                  model,
                  ...(estimatedCostUsd === null
                    ? []
                    : [formatUsd(estimatedCostUsd)]),
                ]),
          ],
        })
        return
      }
      case 'needs_confirmation': {
        const { model } = result.job
        const { chain, costUsd } = result
        await this.tell(
          result.job,
          {
            operation: 'generation.preparedPrice',
            text: noted(
              `got the video. ${chain ? formatChainNeedsConfirmation(chain, costUsd, result.note) : formatNeedsConfirmation(model, costUsd, result.note)}`,
            ),
            context,
            require: [
              ...require,
              ...(chain ? chain.map(step => step.model) : [model]),
              formatUsd(costUsd),
              /\byes\b/i,
              /\bno\b/i,
            ],
          },
          { skill: 'generation', data: { stage: 'confirm', jobId: job.id } },
        )
        return
      }
      case 'preparing':
        return
      default: {
        // cancelled in the meantime: nothing to say
        if (result.kind === 'refused' && result.reason === NOT_PREPARING) return

        const reason = stoppedReason(result)
        const unsure = result.kind === 'error' && result.mayHaveCharged
        await this.fail(
          job,
          reason,
          {
            operation: 'generation.preparedStopped',
            text: noted(
              unsure
                ? "i got the video from that link, but i can't tell if the generation started."
                : "i got the video from that link, but i didn't start the generation.",
            ),
            context,
            require,
            tail: cut(reason, MAX_ERROR_LENGTH),
          },
          // a failed submit has already marked the row, and still needs saying
          result.kind === 'error',
        )
      }
    }
  }

  /**
   * Marks a `preparing` row failed and tells the user. A row that has left
   * `preparing` was cancelled, and is left alone and unsaid unless
   * `tellAnyway`. The first step of a chain takes the rest with it, whichever
   * step's link it was that failed.
   */
  private async fail(
    job: GenerationJob,
    reason: string,
    notice: Notice,
    tellAnyway = false,
  ): Promise<void> {
    const failed = await this.jobs.transition(job.id, 'preparing', {
      status: 'failed',
      error: reason,
    })
    if (!failed || !job.chainId) {
      if (failed || tellAnyway) await this.tell(failed ?? job, notice)
      return
    }

    // failed here, before any submit: nothing of the chain ran. Told with the
    // row as it was, so it is not also reported as one step failing.
    await this.service.stopLaterSteps(failed)
    await this.tell(job, {
      ...notice,
      text: `${notice.text} none of the steps were run or charged.`,
      require: [...(notice.require ?? []), 'none of the steps'],
    })
  }

  private async tell(
    job: GenerationJob,
    notice: Notice,
    followUp?: { skill: string; data: unknown },
  ): Promise<void> {
    try {
      await this.delivery.notify(job, notice, followUp)
    } catch (err) {
      this.logger.warn({ err, jobId: job.id }, 'Could not tell the user')
    }
  }

  /** Something other than the download threw: fail the job, or try later. */
  private async broke(jobId: string, err: unknown): Promise<void> {
    this.logger.error({ err, jobId }, 'Preparing a generation job failed')
    try {
      const job = await this.jobs.findById(jobId)
      if (!job) return
      await this.fail(job, reasonOf(err), {
        operation: 'generation.preparedStopped',
        text: "something went wrong on my end while i was getting that video ready, so i didn't start it. ask again if you still want it.",
        context: tagged('user_text', job.promptSummary),
      })
    } catch (again) {
      this.retryAt.set(jobId, Date.now() + RETRY_AFTER_MS)
      this.logger.error({ err: again, jobId }, 'Could not fail the job')
    }
  }

  /**
   * Who asked, for the download service's records. The row holds no handle, so
   * Discord is asked for it; the stored name stands in when it cannot say.
   */
  private async identityOf(job: GenerationJob): Promise<DiscordIdentity> {
    try {
      const user = await this.client.users.fetch(job.userId)
      return {
        userId: job.userId,
        username: user.username,
        ...(user.globalName ? { displayName: user.globalName } : {}),
      }
    } catch (err) {
      this.logger.warn(
        { err, jobId: job.id },
        'could not look up the requesting user',
      )
      return { userId: job.userId, username: job.userName }
    }
  }

  /** Best effort: the job may have finished on its own in the meantime. */
  private async cancelQuietly(
    download: DownloadClient,
    jobId: string,
    downloadJobId: string,
  ): Promise<void> {
    try {
      await download.cancelJob(downloadJobId)
    } catch (err) {
      this.logger.warn(
        { err, jobId, downloadJobId },
        'could not cancel a download job',
      )
    }
  }
}
