import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common'
import { Mutex } from 'async-mutex'
import { z } from 'zod'

import {
  CatalogModel,
  MuapiCatalogService,
} from 'src/generation/catalog/muapi-catalog.service'
import {
  GenerationInput,
  MediaKind,
  TaskType,
} from 'src/generation/generation.types'
import {
  GenerationGuardService,
  Price,
} from 'src/generation/guard/generation-guard.service'
import {
  GenerationInputResolver,
  InputError,
} from 'src/generation/inputs/generation-input-resolver.service'
import {
  GenerationJob,
  GenerationJobsRepository,
  newJobId,
} from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import {
  buildBody,
  findAlternatives,
  ModelInputSpec,
  parseInputSpec,
  placeMedia,
  SuppliedMedia,
} from 'src/generation/request/request-builder'
import { DiscordIdentity } from 'src/media-operations/request-handling/types/request-context.type'

export interface GenerationDraft {
  user: DiscordIdentity
  guildId: string
  channelId: string
  requestMessageId?: string
  taskType: TaskType
  /** A catalog name, already resolved. */
  model: string
  /** Non-media fields: prompt, aspect_ratio, … */
  values: Record<string, unknown>
  /** Each with `use` set. */
  inputs: GenerationInput[]
  promptSummary: string
}

export type RequestResult =
  | { kind: 'submitted'; job: GenerationJob }
  | {
      kind: 'needs_confirmation'
      job: GenerationJob
      costUsd: number
      note?: string
    }
  | { kind: 'preparing'; job: GenerationJob }
  | { kind: 'refused'; reason: string; message: string }
  | { kind: 'invalid'; issues: { field: string; message: string }[] }
  | { kind: 'incapable'; reasons: string[]; alternatives: CatalogModel[] }
  /** `mayHaveCharged`: no usable answer to a submit, so MuAPI may be running it. */
  | { kind: 'error'; message: string; mayHaveCharged?: boolean }

/** What the locked part of a request decided: an answer, or a counted job to send. */
type Locked = { result: RequestResult } | { send: GenerationJob }

/** What a `preparing` row keeps in its `body` column until it is priced. */
const PreparingBodySchema = z.object({
  draft: z.object({ values: z.record(z.string(), z.unknown()) }),
})

/** The refusal reason of {@link GenerationService.continuePrepared} for a row that moved on. */
export const NOT_PREPARING = 'not_preparing'

/** Statuses a user may still cancel; a submitted job is no longer polled once cancelled. */
const CANCELLABLE: GenerationJob['status'][] = [
  'awaiting_confirmation',
  'preparing',
  'waiting',
  'submitted',
]

const DEFAULT_RECENT_LIMIT = 5

/**
 * How long a row counted as 'submitted' may go without a MuAPI request id
 * before the poller looks at it. The row gets this poll time when it is
 * counted, so a bot that dies during the submit (whose own timeout is 15 s)
 * leaves a row the poller fails and tells the user about, not one that holds a
 * job slot for good.
 */
export const SUBMIT_GRACE_MS = 60 * 1000

/**
 * How long a shutdown waits for submits already on the wire. bootstrapApp
 * force-exits 8 s after a SIGTERM; this leaves time to store the request ids.
 */
export const SHUTDOWN_DRAIN_MS = 6 * 1000

const NOT_PREPARING_MESSAGE =
  "that generation isn't waiting on a download any more."

const PREPARING_LOST_MESSAGE =
  "i lost the details of that request, so i didn't start it. ask again if you still want it."

const NOT_FOUND_MESSAGE =
  "i can't find a generation waiting for your yes. it may have expired or already started."

/** The message a user sees when MuAPI's price estimate fails. */
const ESTIMATE_FAILED_MESSAGE =
  "i couldn't work out what that would cost, so i didn't start it. try again in a bit."

/**
 * MuapiError codes of a submit that got no usable answer: MuAPI may have taken
 * the job, run it and charged for it. Anything else is a definite failure.
 */
const UNANSWERED_CODES: ReadonlySet<string> = new Set([
  'TIMEOUT',
  'NETWORK_ERROR',
  'INVALID_RESPONSE',
])

const MAY_HAVE_CHARGED_MESSAGE =
  "i didn't get a proper answer from MuAPI, so i can't tell if that generation started. MuAPI may still have charged for it. i didn't resend it, so ask again if you still want it."

function refused(reason: string, message: string): RequestResult {
  return { kind: 'refused', reason, message }
}

/** The largest value the model's own `duration` field allows, when it has one. */
function maxDurationOf(spec: ModelInputSpec): number | undefined {
  const field = spec.fields.find(f => f.name === 'duration')
  if (!field) return undefined
  if (field.max !== undefined) return field.max
  const options = (field.enum ?? [])
    .map(Number)
    .filter(value => Number.isFinite(value) && value > 0)
  return options.length > 0 ? Math.max(...options) : undefined
}

/** The columns a job row takes from its draft, priced or not. */
function rowOf(draft: GenerationDraft, spec: ModelInputSpec) {
  return {
    id: newJobId(),
    userId: draft.user.userId,
    userName: draft.user.displayName ?? draft.user.username,
    guildId: draft.guildId,
    channelId: draft.channelId,
    requestMessageId: draft.requestMessageId ?? null,
    taskType: draft.taskType,
    model: draft.model,
    endpoint: spec.endpoint,
    promptSummary: draft.promptSummary,
  }
}

/**
 * Turns a planned request into a job row and, when the guard allows it, a
 * MuAPI submit. Makes no LLM call and sends nothing to Discord: the skill calls
 * it during a chat turn and a background worker calls it for jobs that waited.
 */
@Injectable()
export class GenerationService implements OnModuleDestroy {
  private readonly logger = new Logger(GenerationService.name)
  private readonly locks = new Map<string, Mutex>()
  /** Submits to MuAPI that have not stored their request id yet. */
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly now: () => number

  constructor(
    private readonly client: MuapiClient,
    private readonly catalog: MuapiCatalogService,
    private readonly guard: GenerationGuardService,
    private readonly jobs: GenerationJobsRepository,
    private readonly resolver: GenerationInputResolver,
    @Optional() options?: { now?: () => number },
  ) {
    this.now = options?.now ?? Date.now
  }

  /**
   * A restart (SIGTERM) waits for submits already sent to MuAPI so each one
   * stores its request id. A row left without one cannot be told apart from a
   * job MuAPI never got, and resending it could be charged twice, so the
   * poller fails it. This runs before the database pool closes, because the
   * module of a service that uses the pool is destroyed first.
   */
  async onModuleDestroy(): Promise<void> {
    if (this.inFlight.size === 0) return

    this.logger.log(
      { submits: this.inFlight.size },
      'Waiting for submits to MuAPI before shutting down',
    )
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), SHUTDOWN_DRAIN_MS)
    })
    try {
      const outcome = await Promise.race([
        Promise.allSettled([...this.inFlight]).then(() => 'drained' as const),
        timedOut,
      ])
      if (outcome === 'timeout') {
        this.logger.warn(
          { submits: this.inFlight.size },
          'Shutting down with submits to MuAPI still in flight',
        )
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** The guard's precheck, for callers that want to refuse before doing any work. Null means go on. */
  async precheck(
    userId: string,
  ): Promise<{ reason: string; message: string } | null> {
    const refusal = await this.guard.precheck(userId)
    return refusal ? { reason: refusal.reason, message: refusal.message } : null
  }

  /**
   * A new request. One with a link to a video page is only written down, as
   * `preparing`: its price is not known until the video has been downloaded,
   * which takes too long for a chat turn.
   */
  async request(draft: GenerationDraft): Promise<RequestResult> {
    // the guard's precheck: a refusal writes no row and starts no download
    const refusal = await this.guard.precheck(draft.user.userId)
    if (refusal) return refused(refusal.reason, refusal.message)

    const spec = await this.spec(draft.model)
    if (!spec) return this.specFailed(draft.model)

    return draft.inputs.some(input => input.kind === 'page')
      ? this.insertPreparing(draft, spec)
      : this.priceAndSend(draft, spec)
  }

  /**
   * Prices and runs a `preparing` job whose page inputs have since been
   * downloaded (each one now a video with a URL on our storage), on the same
   * row. Refused with {@link NOT_PREPARING} when the row was cancelled or has
   * already moved on. There is no precheck: the row itself already holds its
   * place under the concurrency caps.
   */
  async continuePrepared(jobId: string): Promise<RequestResult> {
    const job = await this.jobs.findById(jobId)
    if (job?.status !== 'preparing') {
      return refused(NOT_PREPARING, NOT_PREPARING_MESSAGE)
    }

    const stored = PreparingBodySchema.safeParse(job.body)
    if (!stored.success || job.inputs.some(input => input.kind === 'page')) {
      this.logger.error({ jobId }, 'preparing row cannot be continued')
      return { kind: 'error', message: PREPARING_LOST_MESSAGE }
    }

    const spec = await this.spec(job.model)
    if (!spec) return this.specFailed(job.model)

    return this.priceAndSend(
      {
        user: { userId: job.userId, username: job.userName },
        guildId: job.guildId,
        channelId: job.channelId,
        requestMessageId: job.requestMessageId ?? undefined,
        taskType: job.taskType,
        model: job.model,
        values: stored.data.draft.values,
        inputs: job.inputs,
        promptSummary: job.promptSummary,
      },
      spec,
      job.id,
    )
  }

  /** The model's input fields; null when its schema cannot be loaded. */
  private async spec(model: string): Promise<ModelInputSpec | null> {
    try {
      return parseInputSpec(await this.catalog.detail(model))
    } catch (err) {
      this.logger.warn({ err, model }, 'could not load the model schema')
      return null
    }
  }

  private specFailed(model: string): RequestResult {
    return {
      kind: 'error',
      message: `i couldn't load the details for ${model}. try again in a bit.`,
    }
  }

  private insertPreparing(
    draft: GenerationDraft,
    spec: ModelInputSpec,
  ): Promise<RequestResult> {
    return this.withUserLock<RequestResult>(draft.user.userId, async () => {
      // again under the lock: two links at once must not both pass the cap
      const refusal = await this.guard.precheck(draft.user.userId)
      if (refusal) return refused(refusal.reason, refusal.message)

      const job = await this.jobs.insert({
        ...rowOf(draft, spec),
        status: 'preparing',
        body: { draft: { values: draft.values } },
        inputs: draft.inputs,
      })
      return { kind: 'preparing', job }
    })
  }

  /**
   * Everything after the precheck: ready the inputs, place the media, build
   * the body, price it, decide, then store and maybe submit. The job is a new
   * row, or the `preparing` row `preparedId`.
   */
  private async priceAndSend(
    draft: GenerationDraft,
    spec: ModelInputSpec,
    preparedId?: string,
  ): Promise<RequestResult> {
    const userId = draft.user.userId

    // fresh links and video lengths, then put each input with a URL where the
    // model takes it
    let inputs: GenerationInput[]
    try {
      inputs = await this.resolver.ready(draft.inputs)
    } catch (err) {
      if (err instanceof InputError) {
        return { kind: 'error', message: err.message }
      }
      throw err
    }
    const supplied: SuppliedMedia[] = []
    for (const input of inputs) {
      if (input.url && input.kind !== 'page') {
        supplied.push({
          kind: input.kind,
          use: input.use ?? 'source',
          url: input.url,
        })
      }
    }
    const placement = placeMedia(spec, supplied)
    if (!placement.ok) {
      return {
        kind: 'incapable',
        reasons: placement.reasons,
        alternatives: await this.alternatives(draft, supplied),
      }
    }

    const built = buildBody(spec, draft.values, placement.media)
    if (!built.ok) return { kind: 'invalid', issues: built.issues }
    const body = built.body

    // Price, decide and store under the user's lock so two requests cannot both
    // pass the cap. The lock is let go before the submit: a slow MuAPI call
    // blocks nobody.
    const locked = await this.withUserLock<Locked>(userId, async () => {
      let price: Price
      try {
        price = await this.guard.price(draft.model, body, {
          sourceVideoSec: this.sourceVideoSec(inputs),
          maxDuration: maxDurationOf(spec),
        })
      } catch (err) {
        this.logger.warn({ err, model: draft.model }, 'price estimate failed')
        return { result: refused('estimate_failed', ESTIMATE_FAILED_MESSAGE) }
      }

      const decision = await this.guard.decide({
        userId,
        costUsd: price.costUsd,
        lengthUnknown: price.lengthUnknown,
        note: price.note,
        confirmed: false,
      })
      if (decision.action === 'refuse') {
        return { result: refused(decision.reason, decision.message) }
      }

      // 'run': the row is stored already counted against the cap (status
      // 'submitted') so the next request under this lock sees it. Its poll time
      // is the grace period, so the poller reaches it if the submit never lands.
      const priced = {
        body,
        inputs,
        estimatedCostUsd: decision.costUsd,
        costNote: price.note ?? null,
        ...(decision.action === 'confirm'
          ? { status: 'awaiting_confirmation' as const }
          : {
              status: 'submitted' as const,
              nextPollAt: this.submitGraceEnd(),
            }),
      }
      const job = preparedId
        ? await this.jobs.transition(preparedId, 'preparing', {
            ...priced,
            endpoint: spec.endpoint,
          })
        : await this.jobs.insert({ ...rowOf(draft, spec), ...priced })
      // cancelled while it was being priced
      if (!job) {
        return { result: refused(NOT_PREPARING, NOT_PREPARING_MESSAGE) }
      }

      if (decision.action === 'run') return { send: job }
      return {
        result: {
          kind: 'needs_confirmation',
          job,
          costUsd: decision.costUsd,
          ...(decision.note ? { note: decision.note } : {}),
        },
      }
    })
    return 'result' in locked ? locked.result : this.trackedSubmit(locked.send)
  }

  /** The user said yes to an awaiting_confirmation job. */
  async confirm(jobId: string, userId: string): Promise<RequestResult> {
    const refusal = await this.guard.precheck(userId)
    if (refusal) return refused(refusal.reason, refusal.message)

    const locked = await this.withUserLock<Locked>(userId, async () => {
      const found = await this.jobs.findById(jobId)
      if (
        !found ||
        found.userId !== userId ||
        found.status !== 'awaiting_confirmation'
      ) {
        return { result: refused('not_found', NOT_FOUND_MESSAGE) }
      }

      // allowlist, cap and concurrency may have changed since the question
      const decision = await this.guard.decide({
        userId,
        costUsd: found.estimatedCostUsd ?? 0,
        lengthUnknown: false,
        confirmed: true,
      })
      if (decision.action === 'refuse') {
        return { result: refused(decision.reason, decision.message) }
      }

      // compare-and-set: of two yeses only one gets the job
      const claimed = await this.jobs.transition(
        found.id,
        'awaiting_confirmation',
        { status: 'submitted', nextPollAt: this.submitGraceEnd() },
      )
      return claimed
        ? { send: claimed }
        : { result: refused('not_found', NOT_FOUND_MESSAGE) }
    })
    return 'result' in locked ? locked.result : this.trackedSubmit(locked.send)
  }

  /** awaiting_confirmation, preparing or waiting become cancelled; a submitted job is marked cancelled and no longer polled. */
  async cancel(jobId: string, userId: string): Promise<GenerationJob | null> {
    const found = await this.jobs.findById(jobId)
    if (!found || found.userId !== userId) return null
    if (!CANCELLABLE.includes(found.status)) return null
    return this.jobs.transition(found.id, CANCELLABLE, { status: 'cancelled' })
  }

  pendingConfirmation(
    userId: string,
    channelId: string,
  ): Promise<GenerationJob | null> {
    return this.jobs.latestAwaitingConfirmation(userId, channelId)
  }

  recent(
    userId: string,
    channelId: string,
    limit = DEFAULT_RECENT_LIMIT,
  ): Promise<GenerationJob[]> {
    return this.jobs.recentForUser(userId, channelId, limit)
  }

  private trackedSubmit(job: GenerationJob): Promise<RequestResult> {
    const pending = this.submit(job)
    this.inFlight.add(pending)
    const done = () => this.inFlight.delete(pending)
    pending.then(done, done)
    return pending
  }

  /**
   * Sends the job to MuAPI. Called once per job, with the row already counted
   * as submitted. A failure marks it failed and is never retried: a retry
   * could pay twice.
   */
  private async submit(job: GenerationJob): Promise<RequestResult> {
    let requestId: string
    try {
      const sent = await this.client.submit(
        job.endpoint,
        (job.body ?? {}) as Record<string, unknown>,
      )
      requestId = sent.requestId
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      const unanswered =
        err instanceof MuapiError && UNANSWERED_CODES.has(err.code ?? '')
      this.logger.error(
        { err, jobId: job.id, model: job.model },
        'submit to MuAPI failed',
      )
      await this.jobs.update(job.id, {
        status: 'failed',
        error: unanswered
          ? `no answer from MuAPI, so it may still have charged: ${text}`
          : text,
      })
      if (unanswered) {
        return {
          kind: 'error',
          message: MAY_HAVE_CHARGED_MESSAGE,
          mayHaveCharged: true,
        }
      }
      return {
        kind: 'error',
        message:
          err instanceof MuapiError && err.message
            ? `i couldn't start that generation: ${err.message}`
            : "i couldn't start that generation. nothing was charged, try again in a bit.",
      }
    }

    const at = new Date(this.now())
    const updated = await this.jobs.update(job.id, {
      status: 'submitted',
      muapiRequestId: requestId,
      submittedAt: at,
      nextPollAt: at,
    })
    return { kind: 'submitted', job: updated ?? job }
  }

  /** The poll time of a row counted as submitted before MuAPI has answered. */
  private submitGraceEnd(): Date {
    return new Date(this.now() + SUBMIT_GRACE_MS)
  }

  /** Seconds of the source video, 'unknown' when it has none, undefined without one. */
  private sourceVideoSec(
    inputs: GenerationInput[],
  ): number | 'unknown' | undefined {
    const video = inputs.find(
      input => input.kind === 'video' && (input.use ?? 'source') === 'source',
    )
    if (!video) return undefined
    return video.durationSec !== undefined && video.durationSec > 0
      ? video.durationSec
      : 'unknown'
  }

  private async alternatives(
    draft: GenerationDraft,
    supplied: SuppliedMedia[],
  ): Promise<CatalogModel[]> {
    try {
      const near = await this.catalog.get(draft.model)
      if (!near) return []
      const need: Record<MediaKind, number> = { image: 0, video: 0 }
      for (const media of supplied) need[media.kind] += 1
      return findAlternatives(
        await this.catalog.list({ taskType: draft.taskType }),
        near,
        need,
      )
    } catch (err) {
      this.logger.warn({ err, model: draft.model }, 'alternatives unavailable')
      return []
    }
  }

  private async withUserLock<T>(
    userId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    let mutex = this.locks.get(userId)
    if (!mutex) {
      mutex = new Mutex()
      this.locks.set(userId, mutex)
    }
    try {
      return await mutex.runExclusive(work)
    } finally {
      if (!mutex.isLocked()) this.locks.delete(userId)
    }
  }
}
