import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common'
import { Mutex } from 'async-mutex'
import { z } from 'zod'

import { isSpecialJob } from 'src/generation/catalog/job-labels'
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
  newChainId,
  NewGenerationJob,
  newJobId,
} from 'src/generation/jobs/generation-jobs.repository'
import { roundUsd } from 'src/generation/money'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import {
  buildBody,
  ModelInputSpec,
  parseInputSpec,
  placeMedia,
  placementProblem,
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

/**
 * For a chain, `job` is its first step and `chain` every step in order, and
 * `costUsd` is the sum of them all. `step` (0-based) says which step could not
 * be run.
 */
export type RequestResult =
  | { kind: 'submitted'; job: GenerationJob; chain?: GenerationJob[] }
  | {
      kind: 'needs_confirmation'
      job: GenerationJob
      costUsd: number
      note?: string
      chain?: GenerationJob[]
    }
  | { kind: 'preparing'; job: GenerationJob; chain?: GenerationJob[] }
  | { kind: 'refused'; reason: string; message: string }
  | {
      kind: 'invalid'
      issues: { field: string; message: string }[]
      step?: number
    }
  | {
      kind: 'incapable'
      reasons: string[]
      alternatives: CatalogModel[]
      /** How many more could do it. */
      more?: number
      step?: number
    }
  /**
   * `mayHaveCharged`: no usable answer to a submit, so MuAPI may be running it.
   * `laterStepsDropped`: a chain was stored and its first step failed to start.
   */
  | {
      kind: 'error'
      message: string
      mayHaveCharged?: boolean
      step?: number
      laterStepsDropped?: boolean
    }

/** What handing a finished step on to the next one came to. */
export type NextStep =
  | { kind: 'none' }
  | { kind: 'started'; job: GenerationJob }
  /** `job` is the step that could not start, already marked failed. */
  | {
      kind: 'failed'
      job: GenerationJob
      message: string
      mayHaveCharged?: boolean
    }

/** What the locked part of a request decided: an answer, or a counted job to send. */
type Locked = { result: RequestResult } | { send: GenerationJob }

/** The same for a chain, whose first step is the one to send. */
type LockedChain = { result: RequestResult } | { send: GenerationJob[] }

/** A request's inputs made ready and its body built, or why it cannot be. */
type Built =
  | {
      ok: true
      inputs: GenerationInput[]
      body: Record<string, unknown>
    }
  | {
      ok: false
      result: Extract<
        RequestResult,
        { kind: 'error' | 'invalid' | 'incapable' }
      >
    }

/** The most steps one request can chain. */
export const MAX_CHAIN_STEPS = 3

/** Said after a failed step of a chain that has steps behind it. */
export const LATER_STEPS_DROPPED = 'the later steps were not run or charged.'

const TOO_MANY_STEPS_MESSAGE = `i can do at most ${MAX_CHAIN_STEPS} steps in one go.`

const BAD_STEP_INPUT_MESSAGE =
  "that step uses the result of a step that doesn't come before it."

const STEP_OUTPUT_LOST_MESSAGE =
  "i couldn't find the earlier step's result, so i didn't start the next one."

const STEP_UNBUILDABLE_MESSAGE =
  "i couldn't build the next step from the earlier step's result, so i didn't start it."

/**
 * Stands where an earlier step's output will go while a later step is checked
 * and priced. MuAPI's estimate does not open links, and the request is never
 * sent with it: the body is rebuilt from the real output before the submit.
 */
const PENDING_STEP_URL: Record<MediaKind, string> = {
  image: 'https://storage.lilnas.io/generations/earlier-step/result.png',
  video: 'https://storage.lilnas.io/generations/earlier-step/result.mp4',
}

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

/** The 0-based step an `S1`-style input takes its media from. */
function sourceStep(input: GenerationInput): number | null {
  if (input.source !== 'step') return null
  const match = /^S(\d+)$/.exec(input.ref)
  return match ? Number(match[1]) - 1 : -1
}

/** Points each step input at the row of the step it comes from. */
function linkSteps(
  inputs: GenerationInput[],
  ids: string[],
): GenerationInput[] {
  return inputs.map(input => {
    const step = sourceStep(input)
    return step === null
      ? input
      : { ...input, jobId: ids[step], outputIndex: input.outputIndex ?? 0 }
  })
}

/** The length asked of a step, when its request names one. */
function requestedSec(body: Record<string, unknown>): number | 'unknown' {
  const seconds = Number(body.duration)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 'unknown'
}

/** The body without the stand-in links, for a row that waits on its input. */
function withoutPendingUrls(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const pending = new Set<unknown>(Object.values(PENDING_STEP_URL))
  return Object.fromEntries(
    Object.entries(body).filter(([, value]) =>
      Array.isArray(value)
        ? !value.some(item => pending.has(item))
        : !pending.has(value),
    ),
  )
}

/** The draft a stored row stands for, with `values` as its fields. */
function draftOf(
  job: GenerationJob,
  values: Record<string, unknown>,
  inputs: GenerationInput[] = job.inputs,
): GenerationDraft {
  return {
    user: { userId: job.userId, username: job.userName },
    guildId: job.guildId,
    channelId: job.channelId,
    requestMessageId: job.requestMessageId ?? undefined,
    taskType: job.taskType,
    model: job.model,
    values,
    inputs,
    promptSummary: job.promptSummary,
  }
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

    if (job.chainId) return this.continuePreparedChain(job.chainId)

    const stored = PreparingBodySchema.safeParse(job.body)
    if (!stored.success || job.inputs.some(input => input.kind === 'page')) {
      this.logger.error({ jobId }, 'preparing row cannot be continued')
      return { kind: 'error', message: PREPARING_LOST_MESSAGE }
    }

    const spec = await this.spec(job.model)
    if (!spec) return this.specFailed(job.model)

    return this.priceAndSend(
      draftOf(job, stored.data.draft.values),
      spec,
      job.id,
    )
  }

  /**
   * A request of up to {@link MAX_CHAIN_STEPS} steps, each its own job, where a
   * later step may take an earlier one's output (an input with `source: 'step'`
   * and `ref` `S1`, `S2`). Every step is checked, built and priced first; the
   * guard decides once on the sum, and the rows are stored together under one
   * `chainId`: the first submitted (or all awaiting confirmation), the rest
   * `waiting` for {@link startNextStep}.
   *
   * A page link in any step holds all of that back: the chain is only written
   * down (the first step `preparing`, the rest `waiting`) until every link has
   * been fetched and {@link continuePrepared} prices it.
   */
  async requestChain(drafts: GenerationDraft[]): Promise<RequestResult> {
    const [first] = drafts
    if (!first || drafts.length > MAX_CHAIN_STEPS) {
      return refused('too_many_steps', TOO_MANY_STEPS_MESSAGE)
    }
    if (drafts.length === 1) return this.request(first)

    const refusal = await this.guard.precheck(first.user.userId)
    if (refusal) return refused(refusal.reason, refusal.message)

    for (const [step, draft] of drafts.entries()) {
      const earlier = draft.inputs.map(sourceStep)
      if (earlier.some(from => from !== null && (from < 0 || from >= step))) {
        return { kind: 'error', message: BAD_STEP_INPUT_MESSAGE, step }
      }
    }

    const specs: ModelInputSpec[] = []
    for (const [step, draft] of drafts.entries()) {
      const spec = await this.spec(draft.model)
      if (!spec) return { ...this.specFailed(draft.model), step }
      specs.push(spec)
    }

    // a step with a page link is built once its video has been fetched
    const links = drafts.map(draft =>
      draft.inputs.some(input => input.kind === 'page'),
    )
    const fetches = links.includes(true)
    const built: Extract<Built, { ok: true }>[] = []
    for (const [step, draft] of drafts.entries()) {
      if (links[step]) continue
      const one = await this.build(draft, specs[step])
      if (!one.ok) return { ...one.result, step }
      built.push(one)
    }

    return fetches
      ? this.insertPreparingChain(drafts, specs)
      : this.priceAndSendChain(drafts, specs, built)
  }

  /**
   * Hands a finished step of a chain on: the next step gets the finished
   * step's file on our storage as its input (MuAPI can fetch those links) and
   * is submitted. It was priced and agreed to with the rest of the chain, so
   * only whether the user may still generate is checked. Safe to call again:
   * only a `waiting` step is ever started. A step cancelled while it was being
   * sent counts as not started.
   */
  async startNextStep(done: GenerationJob): Promise<NextStep> {
    if (!done.chainId) return { kind: 'none' }
    const chain = await this.jobs.listChain(done.chainId)
    const next = chain.find(row => row.stepIndex === done.stepIndex + 1)
    if (next?.status !== 'waiting') return { kind: 'none' }

    const fail = async (message: string): Promise<NextStep> => {
      const failed = await this.jobs.transition(next.id, 'waiting', {
        status: 'failed',
        error: message,
      })
      return failed
        ? { kind: 'failed', job: failed, message }
        : { kind: 'none' }
    }

    const inputs: GenerationInput[] = []
    for (const input of next.inputs) {
      if (input.source !== 'step') {
        inputs.push(input)
        continue
      }
      const from = chain.find(row => row.id === input.jobId)
      const output = from?.outputs[input.outputIndex ?? 0]
      if (!output) return fail(STEP_OUTPUT_LOST_MESSAGE)
      inputs.push({ ...input, url: output.publicUrl })
    }

    const spec = await this.spec(next.model)
    if (!spec) {
      return fail(
        `i couldn't load the details for ${next.model}, so i didn't start it.`,
      )
    }

    const values = (next.body ?? {}) as Record<string, unknown>
    const built = await this.build(draftOf(next, values, inputs), spec)
    if (!built.ok) {
      this.logger.warn(
        { jobId: next.id, result: built.result.kind },
        'the next step of a chain cannot be built',
      )
      return fail(
        built.result.kind === 'error'
          ? built.result.message
          : STEP_UNBUILDABLE_MESSAGE,
      )
    }

    // already counted against the cap, so this asks only about access
    const access = await this.guard.decide({
      userId: next.userId,
      costUsd: 0,
      lengthUnknown: false,
      confirmed: true,
    })
    if (access.action === 'refuse') return fail(access.message)

    const claimed = await this.jobs.transition(next.id, 'waiting', {
      status: 'submitted',
      body: built.body,
      inputs: built.inputs,
      nextPollAt: this.submitGraceEnd(),
    })
    if (!claimed) return { kind: 'none' }

    const result = await this.trackedSubmit(claimed)
    if (result.kind !== 'error') {
      return result.kind === 'submitted' && result.job.status === 'cancelled'
        ? { kind: 'none' }
        : { kind: 'started', job: claimed }
    }
    const stored = await this.jobs.findById(claimed.id)
    if (stored?.status === 'cancelled') return { kind: 'none' }
    return {
      kind: 'failed',
      job: { ...claimed, status: 'failed' },
      message: result.message,
      ...(result.mayHaveCharged ? { mayHaveCharged: true } : {}),
    }
  }

  /** Cancels the steps of `job`'s chain that come after it and have not started. */
  async stopLaterSteps(job: GenerationJob): Promise<void> {
    if (!job.chainId) return
    for (const row of await this.jobs.listChain(job.chainId)) {
      if (row.stepIndex <= job.stepIndex) continue
      await this.jobs.transition(row.id, ['awaiting_confirmation', 'waiting'], {
        status: 'cancelled',
      })
    }
  }

  private async continuePreparedChain(chainId: string): Promise<RequestResult> {
    const rows = await this.jobs.listChain(chainId)

    const drafts: GenerationDraft[] = []
    for (const row of rows) {
      const stored = PreparingBodySchema.safeParse(row.body)
      if (!stored.success || row.inputs.some(input => input.kind === 'page')) {
        this.logger.error(
          { jobId: row.id },
          'preparing row cannot be continued',
        )
        return { kind: 'error', message: PREPARING_LOST_MESSAGE }
      }
      drafts.push(draftOf(row, stored.data.draft.values))
    }

    const specs: ModelInputSpec[] = []
    const built: Extract<Built, { ok: true }>[] = []
    for (const [step, draft] of drafts.entries()) {
      const spec = await this.spec(draft.model)
      if (!spec) return { ...this.specFailed(draft.model), step }
      const one = await this.build(draft, spec)
      if (!one.ok) return { ...one.result, step }
      specs.push(spec)
      built.push(one)
    }

    return this.priceAndSendChain(drafts, specs, built, rows)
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

  private specFailed(model: string): Extract<RequestResult, { kind: 'error' }> {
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

  private insertPreparingChain(
    drafts: GenerationDraft[],
    specs: ModelInputSpec[],
  ): Promise<RequestResult> {
    const userId = drafts[0].user.userId
    return this.withUserLock<RequestResult>(userId, async () => {
      const refusal = await this.guard.precheck(userId)
      if (refusal) return refused(refusal.reason, refusal.message)

      const ids = drafts.map(() => newJobId())
      const chainId = newChainId()
      const chain = await this.jobs.insertMany(
        drafts.map((draft, step) => ({
          ...rowOf(draft, specs[step]),
          ...this.chainColumns(ids, chainId, step),
          status: step === 0 ? 'preparing' : 'waiting',
          body: { draft: { values: draft.values } },
          inputs: linkSteps(draft.inputs, ids),
        })),
      )
      return { kind: 'preparing', job: chain[0], chain }
    })
  }

  /** A step's place in its chain; the times keep the steps in order in lists. */
  private chainColumns(ids: string[], chainId: string, step: number) {
    return {
      id: ids[step],
      chainId,
      stepIndex: step,
      createdAt: new Date(this.now() + step),
    }
  }

  /**
   * Prices every step, decides once on the sum, then stores the chain (new
   * rows, or the `preparing` chain's own) and maybe submits its first step.
   */
  private async priceAndSendChain(
    drafts: GenerationDraft[],
    specs: ModelInputSpec[],
    built: Extract<Built, { ok: true }>[],
    stored?: GenerationJob[],
  ): Promise<RequestResult> {
    const userId = drafts[0].user.userId
    const ids = stored?.map(row => row.id) ?? drafts.map(() => newJobId())

    const locked = await this.withUserLock<LockedChain>(userId, async () => {
      const prices: Price[] = []
      for (const [step, draft] of drafts.entries()) {
        try {
          prices.push(await this.priceStep(draft, specs[step], built, step))
        } catch (err) {
          this.logger.warn({ err, model: draft.model }, 'price estimate failed')
          return { result: refused('estimate_failed', ESTIMATE_FAILED_MESSAGE) }
        }
      }

      const note = prices.flatMap(price => price.note ?? []).join(' ')
      const decision = await this.guard.decide({
        userId,
        costUsd: roundUsd(
          prices.reduce((total, price) => total + price.costUsd, 0),
        ),
        lengthUnknown: prices.some(price => price.lengthUnknown),
        note: note || undefined,
        confirmed: false,
      })
      if (decision.action === 'refuse') {
        return { result: refused(decision.reason, decision.message) }
      }

      const ask = decision.action === 'confirm'
      const patches = built.map(({ inputs, body }, step) => ({
        status: ask
          ? ('awaiting_confirmation' as const)
          : step === 0
            ? ('submitted' as const)
            : ('waiting' as const),
        body: step === 0 ? body : withoutPendingUrls(body),
        inputs: linkSteps(inputs, ids),
        estimatedCostUsd: prices[step].costUsd,
        costNote: prices[step].note ?? null,
        endpoint: specs[step].endpoint,
        nextPollAt: !ask && step === 0 ? this.submitGraceEnd() : null,
      }))

      const chainId = newChainId()
      const chain = stored
        ? await this.claimPrepared(stored, patches)
        : await this.jobs.insertMany(
            drafts.map((draft, step) => ({
              ...rowOf(draft, specs[step]),
              ...this.chainColumns(ids, chainId, step),
              ...patches[step],
            })),
          )
      // cancelled while it was being priced
      if (!chain) {
        return { result: refused(NOT_PREPARING, NOT_PREPARING_MESSAGE) }
      }

      if (!ask) return { send: chain }
      return {
        result: {
          kind: 'needs_confirmation',
          job: chain[0],
          costUsd: decision.costUsd,
          ...(decision.note ? { note: decision.note } : {}),
          chain,
        },
      }
    })
    return 'result' in locked ? locked.result : this.submitChain(locked.send)
  }

  /**
   * One step's price. A step that edits an earlier step's video is priced by
   * the length asked of that step, or as a video of unknown length.
   */
  private async priceStep(
    draft: GenerationDraft,
    spec: ModelInputSpec,
    built: Extract<Built, { ok: true }>[],
    step: number,
  ): Promise<Price> {
    const { inputs, body } = built[step]
    const video = this.sourceVideo(inputs)
    const from = video ? sourceStep(video) : null

    const price = await this.guard.price(draft.model, body, {
      sourceVideoSec:
        from === null
          ? this.sourceVideoSec(inputs)
          : requestedSec(built[from].body),
      maxDuration: maxDurationOf(spec),
    })
    return from !== null && price.lengthUnknown
      ? {
          ...price,
          note: `step ${step + 1} is billed by how long step ${from + 1}'s video is, which isn't known yet, so it could differ from that estimate.`,
        }
      : price
  }

  /** Moves a `preparing` chain's rows on; null when it was cancelled meanwhile. */
  private async claimPrepared(
    rows: GenerationJob[],
    patches: Partial<NewGenerationJob>[],
  ): Promise<GenerationJob[] | null> {
    const claimed: GenerationJob[] = []
    for (const [step, row] of rows.entries()) {
      const job = await this.jobs.transition(
        row.id,
        step === 0 ? 'preparing' : 'waiting',
        patches[step],
      )
      if (!job) return null
      claimed.push(job)
    }
    return claimed
  }

  /** Submits a stored chain's first step; if that fails the rest are dropped. */
  private async submitChain(chain: GenerationJob[]): Promise<RequestResult> {
    const [first, ...later] = chain
    const result = await this.trackedSubmit(first)
    if (result.kind === 'submitted') {
      return { ...result, chain: [result.job, ...later] }
    }
    if (result.kind !== 'error') return result

    await this.stopLaterSteps(first)
    return {
      ...result,
      message: `${result.message} ${LATER_STEPS_DROPPED}`,
      step: 0,
      laterStepsDropped: true,
    }
  }

  /**
   * Readies the inputs, places the media and builds the body. A step input
   * that has no file yet stands in as {@link PENDING_STEP_URL}.
   */
  private async build(
    draft: GenerationDraft,
    spec: ModelInputSpec,
  ): Promise<Built> {
    // fresh links and video lengths, then put each input with a URL where the
    // model takes it
    let inputs: GenerationInput[]
    try {
      inputs = await this.resolver.ready(draft.inputs)
    } catch (err) {
      if (err instanceof InputError) {
        return { ok: false, result: { kind: 'error', message: err.message } }
      }
      throw err
    }
    const supplied: SuppliedMedia[] = []
    for (const input of inputs) {
      if (input.kind === 'page') continue
      const url =
        input.url ??
        (input.source === 'step' ? PENDING_STEP_URL[input.kind] : undefined)
      if (url) {
        supplied.push({ kind: input.kind, use: input.use ?? 'source', url })
      }
    }
    const placement = placeMedia(spec, supplied)
    if (!placement.ok) {
      return {
        ok: false,
        result: {
          kind: 'incapable',
          reasons: [placementProblem(draft.model, placement.reasons)],
          ...(await this.alternatives(draft, supplied)),
        },
      }
    }

    const built = buildBody(spec, draft.values, placement.media)
    return built.ok
      ? { ok: true, inputs, body: built.body }
      : { ok: false, result: { kind: 'invalid', issues: built.issues } }
  }

  /**
   * Everything after the precheck: build the request, price it, decide, then
   * store and maybe submit. The job is a new row, or the `preparing` row
   * `preparedId`.
   */
  private async priceAndSend(
    draft: GenerationDraft,
    spec: ModelInputSpec,
    preparedId?: string,
  ): Promise<RequestResult> {
    const userId = draft.user.userId

    const built = await this.build(draft, spec)
    if (!built.ok) return built.result
    const { inputs, body } = built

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

  /** The user said yes to an awaiting_confirmation job, or to its whole chain. */
  async confirm(jobId: string, userId: string): Promise<RequestResult> {
    const refusal = await this.guard.precheck(userId)
    if (refusal) return refused(refusal.reason, refusal.message)

    const locked = await this.withUserLock<Locked | LockedChain>(
      userId,
      async () => {
        const found = await this.jobs.findById(jobId)
        if (!found || found.userId !== userId) {
          return { result: refused('not_found', NOT_FOUND_MESSAGE) }
        }
        const chain = found.chainId
          ? await this.jobs.listChain(found.chainId)
          : [found]
        const [first, ...later] = chain
        if (first?.status !== 'awaiting_confirmation') {
          return { result: refused('not_found', NOT_FOUND_MESSAGE) }
        }

        // allowlist, cap and concurrency may have changed since the question
        const decision = await this.guard.decide({
          userId,
          costUsd: roundUsd(
            chain.reduce(
              (total, row) => total + (row.estimatedCostUsd ?? 0),
              0,
            ),
          ),
          lengthUnknown: false,
          confirmed: true,
        })
        if (decision.action === 'refuse') {
          return { result: refused(decision.reason, decision.message) }
        }

        // compare-and-set: of two yeses only one gets the job
        const claimed = await this.jobs.transition(
          first.id,
          'awaiting_confirmation',
          { status: 'submitted', nextPollAt: this.submitGraceEnd() },
        )
        if (!claimed) {
          return { result: refused('not_found', NOT_FOUND_MESSAGE) }
        }
        if (!found.chainId) return { send: claimed }

        const waiting: GenerationJob[] = []
        for (const row of later) {
          const job = await this.jobs.transition(
            row.id,
            'awaiting_confirmation',
            { status: 'waiting' },
          )
          if (job) waiting.push(job)
        }
        return { send: [claimed, ...waiting] }
      },
    )
    if ('result' in locked) return locked.result
    return Array.isArray(locked.send)
      ? this.submitChain(locked.send)
      : this.trackedSubmit(locked.send)
  }

  /**
   * awaiting_confirmation, preparing or waiting become cancelled; a submitted
   * job is marked cancelled and no longer polled. On any step of a chain this
   * cancels every step that still can be.
   */
  async cancel(jobId: string, userId: string): Promise<GenerationJob | null> {
    const found = await this.jobs.findById(jobId)
    if (!found || found.userId !== userId) return null

    const rows = found.chainId
      ? await this.jobs.listChain(found.chainId)
      : [found]
    const cancelled: GenerationJob[] = []
    for (const row of rows) {
      if (!CANCELLABLE.includes(row.status)) continue
      const job = await this.jobs.transition(row.id, CANCELLABLE, {
        status: 'cancelled',
      })
      if (job) cancelled.push(job)
    }
    return cancelled.find(job => job.id === found.id) ?? cancelled[0] ?? null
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
   * could pay twice. The row may be cancelled while MuAPI is answering, so the
   * outcome is only written over a row that is still `submitted`.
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
      await this.jobs.transition(job.id, 'submitted', {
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
    const accepted = { muapiRequestId: requestId, submittedAt: at }
    // A cancelled row keeps its status and is not polled, but still needs the
    // request id: MuAPI bills the job, and the daily spend counts it by that.
    const stored =
      (await this.jobs.transition(job.id, 'submitted', {
        ...accepted,
        status: 'submitted',
        nextPollAt: at,
      })) ?? (await this.jobs.update(job.id, accepted))
    return { kind: 'submitted', job: stored ?? job }
  }

  /** The poll time of a row counted as submitted before MuAPI has answered. */
  private submitGraceEnd(): Date {
    return new Date(this.now() + SUBMIT_GRACE_MS)
  }

  private sourceVideo(inputs: GenerationInput[]): GenerationInput | undefined {
    return inputs.find(
      input => input.kind === 'video' && (input.use ?? 'source') === 'source',
    )
  }

  /** Seconds of the source video, 'unknown' when it has none, undefined without one. */
  private sourceVideoSec(
    inputs: GenerationInput[],
  ): number | 'unknown' | undefined {
    const video = this.sourceVideo(inputs)
    if (!video) return undefined
    return video.durationSec !== undefined && video.durationSec > 0
      ? video.durationSec
      : 'unknown'
  }

  private async alternatives(
    draft: GenerationDraft,
    supplied: SuppliedMedia[],
  ): Promise<{ alternatives: CatalogModel[]; more: number }> {
    try {
      const job = (await this.catalog.get(draft.model))?.job ?? null
      const { models, more } = await this.catalog.alternatives(draft.model, {
        taskType: draft.taskType,
        specialJob: isSpecialJob(job) ? job : null,
        supplied,
      })
      return { alternatives: models, more }
    } catch (err) {
      this.logger.warn({ err, model: draft.model }, 'alternatives unavailable')
      return { alternatives: [], more: 0 }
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
