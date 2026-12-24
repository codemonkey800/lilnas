import {
  AIMessage,
  BaseMessage,
  HumanMessage,
  SystemMessage,
} from '@langchain/core/messages'
import { Injectable } from '@nestjs/common'

import { SpecialJob } from 'src/generation/catalog/job-labels'
import {
  fits,
  misfitOf,
  ModelRequest,
  namesModel,
  Resolution,
} from 'src/generation/catalog/model-match'
import {
  CatalogModel,
  MuapiCatalogService,
} from 'src/generation/catalog/muapi-catalog.service'
import {
  GenerationInput,
  OUTPUT_KIND,
  TaskType,
} from 'src/generation/generation.types'
import { GenerationInputResolver } from 'src/generation/inputs/generation-input-resolver.service'
import { GenerationJobsRepository } from 'src/generation/jobs/generation-jobs.repository'
import { formatUsd } from 'src/generation/money'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import {
  describeFields,
  ModelInputSpec,
  parseInputSpec,
} from 'src/generation/request/request-builder'
import {
  GenerationDraft,
  GenerationService,
  MAX_CHAIN_STEPS,
  RequestResult,
} from 'src/generation/service/generation.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'
import {
  keepsFacts,
  openerNote,
  recentOpeners,
} from 'src/generation/voice/voice'
import { dropOrphanedToolMessages } from 'src/llm/conversation/trim'
import {
  Skill,
  SkillContext,
  SkillInput,
  SkillOutput,
} from 'src/llm/skills/skill.interface'
import { PromptService } from 'src/messages/prompts/prompt.service'

import {
  BALANCE_NOT_ALLOWED_TEXT,
  BALANCE_UNAVAILABLE_TEXT,
  CANCELLED_AFTER_SEND_TEXT,
  CANCELLED_TEXT,
  CATALOG_UNAVAILABLE_TEXT,
  cleanForReply,
  closestFamilies,
  DETAILS_UNAVAILABLE_TEXT,
  fitsWhole,
  formatBalance,
  formatCheapestForJob,
  formatDefaultFallback,
  formatDefaultReplaced,
  formatNeedsConfirmation,
  formatNoFit,
  formatNoMatch,
  formatNoneCapable,
  formatStepBlocked,
  formatSubmitted,
  formatTooManySteps,
  GIVE_UP_TEXT,
  listAmbiguous,
  listChainPriceAsk,
  listChainSubmitted,
  listFamilies,
  listIncapable,
  Listing,
  listJobs,
  listModels,
  listOverview,
  longUserText,
  MAX_REPLY_CHARS,
  MISSING_FRAME_TEXT,
  MISSING_MEDIA_TEXT,
  MODEL_GONE_TEXT,
  NO_JOBS_TEXT,
  NO_MODELS_TEXT,
  noMatchFacts,
  NOT_CANCELLABLE_TEXT,
  NOTHING_WAITING_TEXT,
  PREPARING_TEXT,
  renderListing,
  renderVoicedListing,
  requestVerb,
  summariseFamilies,
  taskTypeLabel,
} from './format'
import {
  chooseInputs,
  describeCarried,
  describeInput,
  placeInputs,
  settleTaskType,
  stripUrls,
  suppliedOf,
} from './inputs'
import { isNo, isYes, pickCandidate } from './parse'
import {
  buildFillPrompt,
  buildPlanPrompt,
  describeAttachments,
  GENERATION_LIST_REPLY_PROMPT,
  GENERATION_REPLY_PROMPT,
  GENERATION_SKILL_DESCRIPTION,
} from './prompts'
import {
  FillSchema,
  GenerationFollowUp,
  isGenerationFollowUp,
  ListReplySchema,
  PendingGeneration,
  Plan,
  PlanSchema,
  PlanStep,
} from './schemas'

/** Messages before the latest one that the plan step reads. */
const PLAN_HISTORY = 4

const PLAN_TIMEOUT = { timeoutMs: 30000 }
const FILL_TIMEOUT = { timeoutMs: 30000 }
const REPLY_TIMEOUT = { timeoutMs: 15000, maxAttempts: 2 }

/**
 * The "on it" acknowledgement. The job is already submitted when it is voiced,
 * but the result post waits for this turn's reply to be sent, so the ack no
 * longer races it. The cap is there to stop a stuck voice call from holding a
 * finished result, not to win a race: one try, then the fixed text.
 */
const ACK_TIMEOUT = { timeoutMs: 6000, maxAttempts: 1 }

/** Names MuAPI, or asks which image or video models exist. */
const GENERATION_MATCH = new RegExp(
  [
    '\\bmu-?api\\b',
    '^\\s*(?:what|which|list|show|tell\\s+me|any)\\b[^.?!]*\\b(?:image|video|animation)\\s+(?:\\w+\\s+){0,2}models?\\b',
  ].join('|'),
  'i',
)

/** Words in a listing request that are not part of a model or family name. */
const LIST_NOISE = new Set([
  'cheap',
  'cheaper',
  'cheapest',
  'best',
  'good',
  'new',
  'newest',
  'popular',
  'price',
  'prices',
  'pricing',
  'cost',
  'costs',
  // The provider's name and filler: they never name a model or family.
  'muapi',
  'mu',
  'api',
  'model',
  'models',
  'available',
  'there',
  'any',
  'all',
])

/** Models of other families are offered one by one up to this many. */
const MAX_OTHERS = 10

/** Newest jobs searched for one to cancel; finished ones can bury a running one. */
const CANCEL_LOOKBACK = 25

/** Longest prompt kept on the job row. */
const PROMPT_SUMMARY_CHARS = 200

const INVALID_TEXT = "i couldn't build a valid request from that."

/** Task types that are nothing without a picture or video to start from. */
const NEEDS_MEDIA: ReadonlySet<TaskType> = new Set([
  'image-to-image',
  'image-to-video',
  'video-to-video',
])

/** Special jobs that can start from text alone. */
const FROM_TEXT: ReadonlySet<SpecialJob> = new Set<SpecialJob>([
  'motion-graphics',
  'image-set',
  'long-image',
])

/** Special jobs that make a video, whatever the plan took them for. */
const MAKES_VIDEO: ReadonlySet<SpecialJob> = new Set<SpecialJob>([
  'reference-to-video',
  'start-end-frame',
  'motion-control',
  'face-swap',
  'motion-graphics',
])

/** Special jobs whose picture and video are both worked on, never references. */
const ALL_SOURCES: ReadonlySet<SpecialJob> = new Set<SpecialJob>([
  'motion-control',
  'face-swap',
  'start-end-frame',
])

/** Planned to work on a picture or video, with none chosen. */
const lacksMedia = (
  { taskType, specialJob }: Pick<PlanStep, 'taskType' | 'specialJob'>,
  inputs: GenerationInput[],
) =>
  specialJob === 'start-end-frame'
    ? inputs.length < 2
    : inputs.length === 0 &&
      (specialJob
        ? !FROM_TEXT.has(specialJob)
        : taskType !== null && NEEDS_MEDIA.has(taskType))

/** What the catalog is asked for on behalf of a request. */
const requestOf = ({
  taskType,
  specialJob = null,
  inputs = [],
}: PendingGeneration): ModelRequest => ({
  taskType,
  specialJob,
  supplied: suppliedOf(inputs),
})

const REROUTE: SkillOutput = { messages: [], followUp: null, reroute: true }

/** The words of a listing request that can name a model or family. */
function listingQuery(plan: Plan): string | null {
  const words = (plan.listQuery ?? plan.modelQuery ?? '')
    .split(/\s+/)
    .filter(
      word =>
        word && !LIST_NOISE.has(word.toLowerCase().replace(/[^a-z0-9]/g, '')),
    )

  return words.length > 0 ? words.join(' ') : null
}

const reply = (
  text: string,
  followUp: GenerationFollowUp | null = null,
): SkillOutput => ({
  messages: [new AIMessage(text.slice(0, MAX_REPLY_CHARS))],
  followUp: followUp ? { data: followUp } : null,
})

/** A reply the bot says in its own voice, with fixed text for when that fails. */
interface Say {
  /** `generation.<case>`, the label of the LLM call. */
  operation: string
  /** Sent as is when the LLM call fails. */
  text: string
  /** What happened, as the voiced reply must tell it; defaults to `text`. */
  facts?: string
  /** What a voiced reply must still contain (names, prices, yes and no). */
  require?: (string | RegExp)[]
  /** Timeout and retries of the LLM call; defaults to {@link REPLY_TIMEOUT}. */
  overrides?: typeof REPLY_TIMEOUT
}

/** A note that goes in front of a reply, on its own line. */
const withNote = (text: string, note?: string) =>
  note ? `${note}\n${text}` : text

const withNoteSay = (say: Say, note?: string): Say =>
  note
    ? {
        ...say,
        text: withNote(say.text, note),
        facts: withNote(say.facts ?? say.text, note),
      }
    : say

const YES_WORD = /\byes\b/i
const NO_WORD = /\bno\b/i

/** What a listing request comes to: a list to show, or a reply to say. */
type Found = { kind: 'list'; listing: Listing } | { kind: 'say'; say: Say }

const list = (listing: Listing): Found => ({ kind: 'list', listing })

const CATALOG_UNAVAILABLE: Say = {
  operation: 'generation.catalogUnavailable',
  text: CATALOG_UNAVAILABLE_TEXT,
}

/** The model a request goes to, or the reply that ends the turn. */
type Chosen =
  | { kind: 'model'; model: CatalogModel; note?: string }
  | { kind: 'reply'; output: SkillOutput }

/** The default model for a request, or what to say when no model will do. */
type Defaulted =
  | { kind: 'model'; model: CatalogModel; note?: string }
  | { kind: 'none'; say: Say }

/** A step's model, or why the step cannot be done. */
type StepModel =
  | { model: CatalogModel; note?: string }
  | { problem: string; require?: string[] }

/** One step of a chain, checked and waiting for its fields to be filled. */
interface ReadyStep {
  model: CatalogModel
  pending: PendingGeneration
  fill: Fill
  note?: string
}

/** A model's fill step, or why it cannot take the request's media after all. */
type Prepared = { fill: Fill } | { misfit: string }

/** Asks the fill step for a model's field values, again with why on a retry. */
type Fill = (
  issues?: { field: string; message: string }[],
) => Promise<Record<string, unknown>>

/**
 * Generating images and videos through MuAPI. The plan step reads the message
 * into a {@link Plan}; model listings come from the catalog, and a request goes
 * to the generation service, which prices it and runs or holds it. The result
 * is posted later by the job poller, not by this turn.
 */
@Injectable()
export class GenerationSkill implements Skill {
  readonly id = 'generation'
  readonly description = GENERATION_SKILL_DESCRIPTION

  constructor(
    private readonly catalog: MuapiCatalogService,
    private readonly service: GenerationService,
    private readonly settings: GenerationSettingsService,
    private readonly prompts: PromptService,
    private readonly resolver: GenerationInputResolver,
    private readonly jobs: GenerationJobsRepository,
    private readonly client: MuapiClient,
  ) {}

  match({ message }: SkillInput): boolean {
    return GENERATION_MATCH.test(String(message.content))
  }

  async run(input: SkillInput, ctx: SkillContext): Promise<SkillOutput> {
    ctx.logger.log({ userId: input.userId }, 'Processing generation request')

    if (isGenerationFollowUp(input.followUp)) {
      return this.continueFollowUp(input.followUp, input, ctx)
    }

    const available = await this.resolver.available({
      text: String(input.message.content),
      media: input.media ?? [],
      replyTo: input.replyTo,
      history: input.history,
      channelId: input.channelId,
      userId: input.userId,
    })
    const plan = await this.plan(input, available, ctx)
    ctx.logger.debug({ plan }, 'Planned generation request')

    switch (plan.intent) {
      case 'list_models':
        return this.listModels(plan, input, ctx)
      case 'generate':
        return this.generate(plan, available, input, ctx)
      case 'confirm':
        return this.confirmWaiting(input, ctx)
      case 'cancel':
        return this.cancelWaiting(input, ctx)
      case 'status':
        return this.status(input, ctx)
      case 'balance':
        return this.balance(input, ctx)
      case 'other':
        return REROUTE
    }
  }

  private async plan(
    input: SkillInput,
    available: GenerationInput[],
    ctx: SkillContext,
  ): Promise<Plan> {
    const lines = await this.describeAvailable(available, ctx)
    const history = input.history
      .filter(message => !SystemMessage.isInstance(message))
      .slice(-PLAN_HISTORY)

    const { output } = await ctx.llm.call({
      operation: 'generation.plan',
      role: 'generation',
      messages: [
        buildPlanPrompt(describeAttachments(input.media, input.replyTo), lines),
        ...dropOrphanedToolMessages(history),
        input.message,
      ],
      schema: PlanSchema,
      overrides: PLAN_TIMEOUT,
    })

    return output
  }

  /** The plan prompt's input list; an earlier result is dated from its job. */
  private describeAvailable(
    available: GenerationInput[],
    ctx: SkillContext,
  ): Promise<string[]> {
    const now = Date.now()

    return Promise.all(
      available.map(async input => {
        let job = null
        try {
          if (input.jobId) job = await this.jobs.findById(input.jobId)
        } catch (error) {
          ctx.logger.warn({ error, jobId: input.jobId }, 'Could not read a job')
        }
        return describeInput(input, job, now)
      }),
    )
  }

  // ── voicing ───────────────────────────────────────────────────────────────

  /**
   * What a reply call is sent: the whole history (led by the system prompt, so
   * the cached prefix stays stable), the reply prompt, the style note and the
   * opener note, then the facts with the user's message as data. The history
   * and the notes are what keep one reply from sounding like the last.
   */
  private replyMessages(
    input: SkillInput,
    prompt: SystemMessage,
    facts: string,
  ): BaseMessage[] {
    const styleNote = this.prompts.getStyleNote(input.history)
    const openers = openerNote(recentOpeners(input.history))

    return [
      ...input.history,
      prompt,
      ...(styleNote ? [styleNote] : []),
      ...(openers ? [openers] : []),
      new HumanMessage(
        `${facts}\n\nThe user's message: ${longUserText(input.message.text)}`,
      ),
    ]
  }

  /**
   * A reply in the bot's voice. The facts are given to the chat model, which
   * may not change them; if the call fails, times out or leaves out something
   * it must keep, the fixed text goes out instead, so a reply always does.
   */
  private async say(
    input: SkillInput,
    ctx: SkillContext,
    {
      operation,
      text,
      facts = text,
      require = [],
      overrides = REPLY_TIMEOUT,
    }: Say,
    followUp: GenerationFollowUp | null = null,
  ): Promise<SkillOutput> {
    try {
      const { output } = await ctx.llm.call({
        operation,
        role: 'chat',
        messages: this.replyMessages(input, GENERATION_REPLY_PROMPT, facts),
        overrides,
      })
      const voiced = output.trim()

      if (voiced && keepsFacts(voiced, require)) {
        return reply(voiced, followUp)
      }
      ctx.logger.warn({ operation }, 'Voiced reply dropped a fact; using text')
    } catch (error) {
      ctx.logger.warn({ error, operation }, 'Could not voice the reply')
    }

    return reply(text, followUp)
  }

  /**
   * A list reply in the bot's voice: the model writes a lead-in and a closing
   * line, and the bullet list between them is inserted by code.
   */
  private async sayList(
    input: SkillInput,
    ctx: SkillContext,
    operation: string,
    listing: Listing,
    followUp: GenerationFollowUp | null = null,
    overrides = REPLY_TIMEOUT,
  ): Promise<SkillOutput> {
    try {
      const { output } = await ctx.llm.call({
        operation,
        role: 'chat',
        messages: this.replyMessages(
          input,
          GENERATION_LIST_REPLY_PROMPT,
          listing.facts,
        ),
        schema: ListReplySchema,
        overrides,
      })

      return reply(
        renderVoicedListing(listing, output.intro, output.outro),
        followUp,
      )
    } catch (error) {
      ctx.logger.warn({ error, operation }, 'Could not voice the listing')
      return reply(renderListing(listing), followUp)
    }
  }

  // ── listings ──────────────────────────────────────────────────────────────

  private async listModels(
    plan: Plan,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    let found: Found
    try {
      found = await this.listing(plan)
    } catch (error) {
      ctx.logger.warn({ error }, 'Could not load the MuAPI catalog')
      return this.say(input, ctx, CATALOG_UNAVAILABLE)
    }

    return found.kind === 'list'
      ? this.sayList(input, ctx, 'generation.listing', found.listing)
      : this.say(input, ctx, found.say)
  }

  /** The listing reply; throws when the catalog cannot be loaded. */
  private async listing(plan: Plan): Promise<Found> {
    const { taskType, specialJob } = plan
    const query = listingQuery(plan) ?? undefined
    const { models, hidden } = await this.catalog.toList({
      taskType,
      specialJob,
      query: query ?? null,
    })

    if (!taskType && !specialJob && !query) return list(listOverview(models))

    if (models.length === 0) {
      const all = await this.catalog.toList({
        taskType,
        specialJob,
        query: null,
      })
      const closest = closestFamilies(
        summariseFamilies(all.models),
        query ?? '',
      )
      return {
        kind: 'say',
        say: {
          operation: 'generation.noMatch',
          text: formatNoMatch(taskType, query ?? null, closest),
          facts: noMatchFacts(taskType, query ?? null, closest),
        },
      }
    }

    // every model by name when they fit in a reply, else a shorter overview
    const scope = { taskType, specialJob, query, hidden }
    const oneByOne = listModels(models, scope)
    if (fitsWhole(oneByOne)) return list(oneByOne)
    if (!taskType && !specialJob) return list(listOverview(models, query))
    return list(
      summariseFamilies(models).length > 1
        ? listFamilies(models, scope)
        : oneByOne,
    )
  }

  // ── follow-ups ────────────────────────────────────────────────────────────

  private async continueFollowUp(
    followUp: GenerationFollowUp,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    const text = String(input.message.content)

    if (followUp.stage === 'confirm') {
      if (isYes(text)) {
        return this.render(
          await this.service.confirm(followUp.jobId, input.userId),
          null,
          input,
          ctx,
        )
      }
      if (isNo(text)) return this.cancelJob(followUp.jobId, input, ctx)
      return REROUTE
    }

    // a new attachment is a new request, whatever model it names
    const attached = input.media?.some(each => each.origin === 'attachment')
    const picked = attached ? null : pickCandidate(text, followUp.candidates)
    if (!picked) return REROUTE

    const chosen = await this.modelNamed(picked, input, ctx)
    if (chosen.kind === 'reply') return chosen.output
    return this.makeWith(chosen.model, followUp.pending, input, ctx)
  }

  // ── making things ─────────────────────────────────────────────────────────

  private async generate(
    plan: Plan,
    available: GenerationInput[],
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    // A person who may not generate costs the plan call and nothing else.
    const refusal = await this.service.precheck(input.userId)
    if (refusal) return this.refuse(refusal.message, input, ctx)

    if (plan.steps.length > 1) {
      return this.generateChain(plan.steps, available, input, ctx)
    }
    // one listed step is an ordinary request
    const request: PlanStep = plan.steps[0] ?? plan
    const inputs = chooseInputs(request.inputs, available)
    // never run it from text alone: that is paid for and is not what was asked
    if (lacksMedia(request, inputs)) {
      return this.askForMedia(request, input, ctx)
    }
    const pending = this.pendingFor(request, inputs, input)

    const chosen = await this.chooseModel(
      request.modelQuery,
      pending,
      input,
      ctx,
    )
    if (chosen.kind === 'reply') return chosen.output
    return this.makeWith(chosen.model, pending, input, ctx, chosen.note)
  }

  /** Asks for the media a request is about; nothing is filled or submitted. */
  private askForMedia(
    { taskType, specialJob }: PlanStep,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    if (specialJob === 'start-end-frame') {
      return this.say(input, ctx, {
        operation: 'generation.missingMedia',
        text: MISSING_FRAME_TEXT,
        require: [/two/i],
      })
    }
    return this.say(input, ctx, {
      operation: 'generation.missingMedia',
      text: MISSING_MEDIA_TEXT(
        taskType === 'video-to-video' ? 'video' : 'image',
      ),
      require: [/attach/i, /link/i, /repl/i],
    })
  }

  private pendingFor(
    request: PlanStep,
    inputs: GenerationInput[],
    input: SkillInput,
  ): PendingGeneration {
    const { specialJob } = request
    if (specialJob && ALL_SOURCES.has(specialJob)) {
      inputs = inputs.map(each => ({ ...each, use: 'source' }))
    }
    const taskType = settleTaskType(
      inputs,
      specialJob && MAKES_VIDEO.has(specialJob)
        ? 'text-to-video'
        : (request.taskType ?? 'text-to-image'),
    )
    return {
      taskType,
      ...(specialJob ? { specialJob } : {}),
      // The fill step reads this, so a pasted link is taken out of it.
      prompt:
        stripUrls(request.prompt?.trim() || String(input.message.content)) ||
        taskTypeLabel(taskType),
      options: request.options,
      requestMessageId: input.messageId,
      ...(inputs.length > 0 ? { inputs } : {}),
    }
  }

  // ── chains ────────────────────────────────────────────────────────────────

  /**
   * Several steps from one message. Every step gets its model, capability
   * check and fields before anything is asked of the service, so a step that
   * cannot be built stops the whole request with nothing spent.
   */
  private async generateChain(
    steps: PlanStep[],
    available: GenerationInput[],
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    if (steps.length > MAX_CHAIN_STEPS) {
      return this.say(input, ctx, {
        operation: 'generation.tooManySteps',
        text: formatTooManySteps(MAX_CHAIN_STEPS, steps.length),
        require: [String(MAX_CHAIN_STEPS)],
      })
    }

    const ready: ReadyStep[] = []
    // what each earlier step will have made, for the steps that use it
    const results: GenerationInput[] = []

    for (const [index, step] of steps.entries()) {
      const inputs = this.stepInputs(step, available, results)
      // only the first step can: a later one takes the step before it
      if (lacksMedia(step, inputs)) {
        return this.askForMedia(step, input, ctx)
      }
      const pending = this.pendingFor(step, inputs, input)

      let chosen: StepModel
      try {
        chosen = await this.stepModel(step.modelQuery, pending)
      } catch (error) {
        ctx.logger.warn({ error }, 'Could not load the MuAPI catalog')
        return this.say(input, ctx, CATALOG_UNAVAILABLE)
      }
      if ('problem' in chosen) {
        return this.stepBlocked(
          index,
          chosen.problem,
          input,
          ctx,
          chosen.require,
        )
      }
      const { model, note } = chosen

      let prepared: Prepared
      try {
        prepared = await this.prepare(model, pending, ctx)
      } catch (error) {
        ctx.logger.warn({ error, model: model.name }, 'Could not load it')
        return this.stepBlocked(
          index,
          DETAILS_UNAVAILABLE_TEXT(model.name),
          input,
          ctx,
          [model.name],
        )
      }
      if ('misfit' in prepared) {
        const { models } = await this.alternativesFor(model, pending, ctx)
        const names = models.map(other => other.name)
        const offer =
          names.length > 0
            ? ` these could: ${names.join(', ')}. ask again with one of those.`
            : ''
        return this.stepBlocked(
          index,
          `${model.name} ${prepared.misfit}.${offer}`,
          input,
          ctx,
          [model.name, ...names],
        )
      }

      ready.push({ model, pending, fill: prepared.fill, note })
      results.push({
        ref: `S${index + 1}`,
        kind: OUTPUT_KIND[model.taskType],
        source: 'step',
      })
    }

    const drafts: GenerationDraft[] = []
    for (const { model, pending, fill } of ready) {
      drafts.push(this.draftFor(model, pending, await fill(), input))
    }

    let result = await this.service.requestChain(drafts)
    // one more try for each step whose values were turned down
    const retried = new Set<number>()
    while (
      result.kind === 'invalid' &&
      result.step !== undefined &&
      !retried.has(result.step)
    ) {
      const { step, issues } = result
      retried.add(step)
      drafts[step] = { ...drafts[step], values: await ready[step].fill(issues) }
      result = await this.service.requestChain(drafts)
    }

    const stopped = this.stoppedStep(result, ready)
    if (stopped) {
      return this.stepBlocked(
        stopped.step,
        stopped.why,
        input,
        ctx,
        stopped.require,
      )
    }

    const notes = ready.flatMap(({ note }, index) =>
      note ? [`step ${index + 1}: ${note}`] : [],
    )
    return this.render(result, null, input, ctx, notes.join('\n') || undefined)
  }

  /**
   * A step's inputs, from the listed ones and the earlier steps' results. A
   * later step that needs media and names none takes the step before it.
   */
  private stepInputs(
    step: PlanStep,
    available: GenerationInput[],
    results: GenerationInput[],
  ): GenerationInput[] {
    const inputs = chooseInputs(step.inputs, [...available, ...results])
    const previous = results.at(-1)

    return inputs.length === 0 &&
      previous &&
      step.taskType &&
      NEEDS_MEDIA.has(step.taskType)
      ? [{ ...previous, use: 'source' }]
      : inputs
  }

  /**
   * Like {@link chooseModel}, without a pick follow-up: a chain is asked for
   * again as a whole, so the reason is all there is to say.
   *
   * @throws When the catalog cannot be loaded.
   */
  private async stepModel(
    query: string | null,
    pending: PendingGeneration,
  ): Promise<StepModel> {
    if (!query || !namesModel(query)) {
      const found = await this.pickDefault(pending)
      return found.kind === 'model'
        ? found
        : { problem: found.say.text, require: found.say.require?.map(String) }
    }

    const resolution = await this.catalog.resolve(query, requestOf(pending))
    const names = (models: CatalogModel[]) => models.map(model => model.name)

    switch (resolution.kind) {
      case 'exact':
        return { model: resolution.model }
      case 'ambiguous': {
        const candidates = names(resolution.candidates)
        return {
          problem: `"${cleanForReply(query)}" could mean several models: ${candidates.join(', ')}. ask again with the full name of one.`,
          require: candidates,
        }
      }
      case 'none': {
        const offered = names(this.offered(resolution))
        const why = this.whyNone(query, resolution, pending)
        return offered.length > 0
          ? {
              problem: `${why} these can: ${offered.join(', ')}. ask again with one of those.`,
              require: offered,
            }
          : { problem: formatNoFit(why, resolution.others, query) }
      }
    }
  }

  /** The reason the service turned one step down, if it did. */
  private stoppedStep(
    result: RequestResult,
    ready: ReadyStep[],
  ): { step: number; why: string; require: string[] } | null {
    switch (result.kind) {
      case 'invalid':
        return result.step === undefined
          ? null
          : {
              step: result.step,
              why: GIVE_UP_TEXT(ready[result.step].model.name),
              require: [ready[result.step].model.name],
            }
      case 'incapable': {
        if (result.step === undefined) return null
        const others = result.alternatives.map(model => model.name)
        return {
          step: result.step,
          why: `${result.reasons.join('; ')}.${others.length > 0 ? ` these could: ${others.join(', ')}.` : ''}`,
          require: [],
        }
      }
      case 'error':
        // a failed submit is not a step that could not be built
        return result.step === undefined || result.laterStepsDropped
          ? null
          : { step: result.step, why: result.message, require: [] }
      default:
        return null
    }
  }

  private stepBlocked(
    step: number,
    why: string,
    input: SkillInput,
    ctx: SkillContext,
    require: string[] = [],
  ): Promise<SkillOutput> {
    return this.say(input, ctx, {
      operation: 'generation.stepBlocked',
      text: formatStepBlocked(step, why),
      require: [`step ${step + 1}`, ...require],
    })
  }

  /** A refusal from the service: not allowed, over a cap, or switched off. */
  private refuse(
    message: string,
    input: SkillInput,
    ctx: SkillContext,
    note?: string,
  ): Promise<SkillOutput> {
    return this.say(input, ctx, {
      operation: 'generation.refusal',
      text: withNote(message, note),
      facts: `The request was refused. Reason: ${withNote(message, note)}`,
    })
  }

  /** The user's named model, or the default for the task type. */
  private async chooseModel(
    query: string | null,
    pending: PendingGeneration,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<Chosen> {
    try {
      return query && namesModel(query)
        ? await this.resolveQuery(query, pending, input, ctx)
        : await this.defaultModel(pending, input, ctx)
    } catch (error) {
      ctx.logger.warn({ error }, 'Could not load the MuAPI catalog')
      return {
        kind: 'reply',
        output: await this.say(input, ctx, CATALOG_UNAVAILABLE),
      }
    }
  }

  private async resolveQuery(
    query: string,
    pending: PendingGeneration,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<Chosen> {
    const resolution = await this.catalog.resolve(query, requestOf(pending))

    switch (resolution.kind) {
      case 'exact':
        return { kind: 'model', model: resolution.model }
      case 'ambiguous':
        return {
          kind: 'reply',
          output: await this.sayList(
            input,
            ctx,
            'generation.ambiguous',
            listAmbiguous(resolution.candidates),
            {
              stage: 'pick_model',
              candidates: resolution.candidates.map(model => model.name),
              pending,
            },
          ),
        }
      case 'none':
        return {
          kind: 'reply',
          output: await this.noneFits(query, resolution, pending, input, ctx),
        }
    }
  }

  /** The models to offer by number when the named one will not do. */
  private offered({
    candidates,
    others,
  }: Extract<Resolution, { kind: 'none' }>): CatalogModel[] {
    if (candidates.length > 0) return candidates
    return others.length <= MAX_OTHERS ? others : []
  }

  /** Why the name led nowhere. */
  private whyNone(
    query: string,
    { known, misfit }: Extract<Resolution, { kind: 'none' }>,
    { taskType, specialJob }: PendingGeneration,
  ): string {
    if (misfit) return `${misfit.model.name} ${misfit.why}.`
    return known
      ? `no "${cleanForReply(query)}" model can ${requestVerb(taskType, specialJob)}.`
      : MODEL_GONE_TEXT(query)
  }

  /** The named model does not do this: its family's that do, else who can. */
  private noneFits(
    query: string,
    resolution: Extract<Resolution, { kind: 'none' }>,
    pending: PendingGeneration,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    const why = this.whyNone(query, resolution, pending)
    const offered = this.offered(resolution)
    if (offered.length > 0) {
      return this.sayIncapable([why], offered, 0, pending, input, ctx)
    }

    return this.say(input, ctx, {
      operation: 'generation.modelNotFound',
      text: formatNoFit(why, resolution.others, query),
    })
  }

  private async defaultModel(
    pending: PendingGeneration,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<Chosen> {
    const found = await this.pickDefault(pending)
    return found.kind === 'model'
      ? found
      : { kind: 'reply', output: await this.say(input, ctx, found.say) }
  }

  private async pickDefault(pending: PendingGeneration): Promise<Defaulted> {
    const { taskType, specialJob } = pending
    const request = requestOf(pending)
    const { defaultModels } = await this.settings.get()
    // a default is for the general job only
    const name = specialJob ? undefined : defaultModels[taskType]

    const found = name ? await this.catalog.get(name) : null
    const why = found && misfitOf(found, request)
    // an unlabelled one was chosen on the admin page, so it is meant
    if (found && !why && (found.job === null || fits(found, request))) {
      return { kind: 'model', model: found }
    }

    const [cheapest] = await this.catalog.fitting(request)
    if (!cheapest && found && !why) return { kind: 'model', model: found }
    const misfit = found && (why ?? "isn't made for that")
    if (!cheapest) {
      const { models } = await this.catalog.toList({
        taskType,
        specialJob,
        query: null,
      })
      const near = found ?? models[0]
      const reason = near && (misfitOf(near, request) ?? misfit)
      const say: Say = reason
        ? {
            operation: 'generation.incapable',
            text: formatNoneCapable(taskType, near.name, reason),
            require: [near.name],
          }
        : { operation: 'generation.noModels', text: NO_MODELS_TEXT }
      return { kind: 'none', say }
    }

    const note = specialJob
      ? formatCheapestForJob(specialJob, cheapest.name)
      : found && misfit
        ? formatDefaultReplaced(found.name, misfit, cheapest.name)
        : name
          ? formatDefaultFallback(name, cheapest.name)
          : undefined
    return { kind: 'model', model: cheapest, note }
  }

  /** A model the user picked from a list, by its catalog name. */
  private async modelNamed(
    name: string,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<Chosen> {
    try {
      const model = await this.catalog.get(name)
      return model
        ? { kind: 'model', model }
        : {
            kind: 'reply',
            output: await this.say(input, ctx, {
              operation: 'generation.modelNotFound',
              text: MODEL_GONE_TEXT(name),
            }),
          }
    } catch (error) {
      ctx.logger.warn({ error }, 'Could not load the MuAPI catalog')
      return {
        kind: 'reply',
        output: await this.say(input, ctx, CATALOG_UNAVAILABLE),
      }
    }
  }

  /** Models that can take the request instead; none when the catalog is down. */
  private async alternativesFor(
    model: CatalogModel,
    pending: PendingGeneration,
    ctx: SkillContext,
  ): Promise<{ models: CatalogModel[]; more: number }> {
    try {
      return await this.catalog.alternatives(model.name, requestOf(pending))
    } catch (error) {
      ctx.logger.warn({ error, model: model.name }, 'No alternatives')
      return { models: [], more: 0 }
    }
  }

  /**
   * The model cannot take the chosen media: says why and offers those
   * that can. Picking one carries on with the same request.
   */
  private async offerAlternatives(
    model: CatalogModel,
    misfit: string,
    pending: PendingGeneration,
    input: SkillInput,
    ctx: SkillContext,
    note?: string,
  ): Promise<SkillOutput> {
    const { models, more } = await this.alternativesFor(model, pending, ctx)
    return this.sayIncapable(
      [`${model.name} ${misfit}.`],
      models,
      more,
      pending,
      input,
      ctx,
      note,
      [model.name],
    )
  }

  private sayIncapable(
    reasons: string[],
    alternatives: CatalogModel[],
    more: number,
    pending: PendingGeneration | null,
    input: SkillInput,
    ctx: SkillContext,
    note?: string,
    require: string[] = [],
  ): Promise<SkillOutput> {
    if (alternatives.length === 0) {
      const why = reasons.join(' ')
      return this.say(
        input,
        ctx,
        withNoteSay(
          {
            operation: 'generation.incapable',
            text: why,
            facts: `The model cannot do what they asked. Why: ${why}`,
            require: /reference/i.test(why)
              ? [...require, /reference/i]
              : require,
          },
          note,
        ),
      )
    }

    const listing = listIncapable(reasons, alternatives, more)
    return this.sayList(
      input,
      ctx,
      'generation.incapable',
      {
        ...listing,
        keep: withNote(listing.keep ?? '', note),
        facts: withNote(listing.facts, note),
      },
      pending
        ? {
            stage: 'pick_model',
            candidates: alternatives.map(model => model.name),
            pending,
          }
        : null,
    )
  }

  /**
   * Checks the model can take the media, fills its fields and asks the service
   * to run it; one retry on invalid values.
   */
  private async makeWith(
    model: CatalogModel,
    pending: PendingGeneration,
    input: SkillInput,
    ctx: SkillContext,
    note?: string,
  ): Promise<SkillOutput> {
    let prepared: Prepared
    try {
      prepared = await this.prepare(model, pending, ctx)
    } catch (error) {
      ctx.logger.warn({ error, model: model.name }, 'Could not load the model')
      return this.say(input, ctx, {
        operation: 'generation.detailsUnavailable',
        text: DETAILS_UNAVAILABLE_TEXT(model.name),
        require: [model.name],
      })
    }
    if ('misfit' in prepared) {
      return this.offerAlternatives(
        model,
        prepared.misfit,
        pending,
        input,
        ctx,
        note,
      )
    }

    let issues: { field: string; message: string }[] | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await this.service.request(
        this.draftFor(model, pending, await prepared.fill(issues), input),
      )

      if (result.kind !== 'invalid') {
        return this.render(result, pending, input, ctx, note)
      }
      issues = result.issues
    }

    ctx.logger.warn({ model: model.name, issues }, 'Fill stayed invalid')
    return this.say(input, ctx, {
      operation: 'generation.invalid',
      text: GIVE_UP_TEXT(model.name),
      require: [model.name],
    })
  }

  /**
   * Places the request's media in the model's own fields, then readies its
   * fill step. The numbers the prompt may use come from that placement.
   *
   * @throws When the model's schema cannot be loaded.
   */
  private async prepare(
    model: CatalogModel,
    pending: PendingGeneration,
    ctx: SkillContext,
  ): Promise<Prepared> {
    const inputs = pending.inputs ?? []
    const spec: ModelInputSpec = parseInputSpec(
      await this.catalog.detail(model.name),
    )
    const placement = placeInputs(spec, inputs)
    if (!placement.ok) return { misfit: placement.reasons.join(' and ') }

    const allowed = new Set(
      spec.fields
        .filter(field => !field.media && !field.unsupportedMedia)
        .map(field => field.name),
    )
    const described = describeFields(spec)
    const media = describeCarried(inputs, placement)

    return {
      fill: issues =>
        this.fill(model, described, allowed, pending, media, issues, ctx),
    }
  }

  private draftFor(
    model: CatalogModel,
    pending: PendingGeneration,
    values: Record<string, unknown>,
    input: SkillInput,
  ): GenerationDraft {
    return {
      user: { ...input.discord, userId: input.userId },
      guildId: input.guildId,
      channelId: input.channelId,
      taskType: model.taskType,
      model: model.name,
      values,
      inputs: pending.inputs ?? [],
      requestMessageId: pending.requestMessageId ?? input.messageId,
      promptSummary: pending.prompt
        .replace(/\s+/g, ' ')
        .slice(0, PROMPT_SUMMARY_CHARS),
    }
  }

  /**
   * The model's field values for the user's prompt. Only fields that take
   * text, numbers or switches are kept, and no URL survives: links to media
   * are placed by code, never written by the model.
   */
  private async fill(
    model: CatalogModel,
    fields: string,
    allowed: Set<string>,
    pending: PendingGeneration,
    media: string | null,
    issues: { field: string; message: string }[] | undefined,
    ctx: SkillContext,
  ): Promise<Record<string, unknown>> {
    const { output } = await ctx.llm.call({
      operation: 'generation.fill',
      role: 'generation',
      messages: [
        buildFillPrompt({
          model: model.name,
          description: model.description,
          fields,
          options: pending.options,
          media,
          issues,
        }),
        new HumanMessage(pending.prompt),
      ],
      schema: FillSchema,
      overrides: FILL_TIMEOUT,
    })

    const values: Record<string, unknown> = {}
    for (const { name, value } of output.values) {
      if (!allowed.has(name) || value === null) continue

      if (typeof value === 'string') {
        const text = stripUrls(value)
        if (text) values[name] = text
      } else {
        values[name] = value
      }
    }
    return values
  }

  /** The reply to a request's outcome: facts built in code, said in the bot's voice. */
  private async render(
    result: RequestResult,
    pending: PendingGeneration | null,
    input: SkillInput,
    ctx: SkillContext,
    note?: string,
  ): Promise<SkillOutput> {
    switch (result.kind) {
      case 'submitted': {
        if (result.chain) {
          const listing = listChainSubmitted(result.chain)
          return this.sayList(
            input,
            ctx,
            'generation.submitted',
            { ...listing, keep: withNote(listing.keep ?? '', note) },
            null,
            ACK_TIMEOUT,
          )
        }
        const { model, estimatedCostUsd } = result.job
        return this.say(
          input,
          ctx,
          withNoteSay(
            {
              operation: 'generation.submitted',
              text: formatSubmitted(model, estimatedCostUsd),
              require:
                estimatedCostUsd === null
                  ? [model]
                  : [model, formatUsd(estimatedCostUsd)],
              overrides: ACK_TIMEOUT,
            },
            note,
          ),
        )
      }
      case 'needs_confirmation': {
        if (result.chain) {
          const listing = listChainPriceAsk(
            result.chain,
            result.costUsd,
            result.note,
          )
          return this.sayList(
            input,
            ctx,
            'generation.priceAsk',
            { ...listing, keep: withNote(listing.keep ?? '', note) },
            { stage: 'confirm', jobId: result.job.id },
          )
        }
        const { model } = result.job
        const text = formatNeedsConfirmation(model, result.costUsd, result.note)
        return this.say(
          input,
          ctx,
          withNoteSay(
            {
              operation: 'generation.priceAsk',
              text,
              facts: `This generation costs money, so it waits for the user's go-ahead. Model: ${model}. Estimated cost: about ${formatUsd(result.costUsd)}.${result.note ? ` Note: ${result.note}` : ''} Ask them to reply yes to run it or no to cancel it.`,
              require: [model, formatUsd(result.costUsd), YES_WORD, NO_WORD],
            },
            note,
          ),
          { stage: 'confirm', jobId: result.job.id },
        )
      }
      case 'preparing':
        return this.say(
          input,
          ctx,
          withNoteSay(
            {
              operation: 'generation.preparing',
              text: PREPARING_TEXT,
              facts: `${PREPARING_TEXT} Model${result.chain ? 's, step by step' : ''}: ${(result.chain ?? [result.job]).map(job => job.model).join(', ')}.`,
              require: [/price/i],
            },
            note,
          ),
        )
      case 'refused':
        return this.refuse(result.message, input, ctx, note)
      case 'error':
        // A failure, not a refusal: nobody turned the user down.
        return this.say(
          input,
          ctx,
          withNoteSay(
            {
              operation: 'generation.error',
              text: result.message,
              require: [
                ...(result.mayHaveCharged ? ['may still have charged'] : []),
                ...(result.laterStepsDropped ? ['not run or charged'] : []),
              ],
            },
            note,
          ),
        )
      case 'incapable':
        return this.sayIncapable(
          result.reasons,
          result.alternatives,
          result.more ?? 0,
          pending,
          input,
          ctx,
          note,
        )
      case 'invalid':
        return this.say(
          input,
          ctx,
          withNoteSay(
            { operation: 'generation.invalid', text: INVALID_TEXT },
            note,
          ),
        )
    }
  }

  // ── confirm, cancel, status ───────────────────────────────────────────────

  /** A "yes" with no follow-up: the user's newest job waiting for one. */
  private async confirmWaiting(
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    const job = await this.service.pendingConfirmation(
      input.userId,
      input.channelId,
    )
    if (!job) return this.nothingWaiting(input, ctx)

    return this.render(
      await this.service.confirm(job.id, input.userId),
      null,
      input,
      ctx,
    )
  }

  /**
   * "cancel that" with no follow-up: the user's newest job waiting for a yes,
   * or else their newest one still fetching its input or with steps to run.
   */
  private async cancelWaiting(
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    const job =
      (await this.service.pendingConfirmation(input.userId, input.channelId)) ??
      (await this.unfinishedJob(input))
    if (!job) return this.nothingWaiting(input, ctx)

    return this.cancelJob(job.id, input, ctx)
  }

  /** A chain with steps to run has a `waiting` row, so it is found by that. */
  private async unfinishedJob(input: SkillInput) {
    const jobs = await this.service.recent(
      input.userId,
      input.channelId,
      CANCEL_LOOKBACK,
    )

    return jobs.find(
      job => job.status === 'preparing' || job.status === 'waiting',
    )
  }

  private nothingWaiting(
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    return this.say(input, ctx, {
      operation: 'generation.nothingWaiting',
      text: NOTHING_WAITING_TEXT,
    })
  }

  private async cancelJob(
    jobId: string,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    const cancelled = await this.service.cancel(jobId, input.userId)
    if (!cancelled) {
      return this.say(input, ctx, {
        operation: 'generation.notCancellable',
        text: NOT_CANCELLABLE_TEXT,
      })
    }

    const rows = cancelled.chainId
      ? await this.jobs.listChain(cancelled.chainId)
      : [cancelled]
    // a row gets its poll time when it is counted for a submit, so one whose
    // request id is not stored yet still counts as sent
    const sent = rows.some(row => row.muapiRequestId || row.nextPollAt)

    return this.say(input, ctx, {
      operation: 'generation.cancelled',
      ...(sent
        ? {
            text: CANCELLED_AFTER_SEND_TEXT,
            require: ['may still be charged'],
          }
        : { text: CANCELLED_TEXT }),
    })
  }

  private async status(
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    const jobs = await this.service.recent(input.userId, input.channelId)

    return jobs.length > 0
      ? this.sayList(input, ctx, 'generation.status', listJobs(jobs))
      : this.say(input, ctx, {
          operation: 'generation.status',
          text: NO_JOBS_TEXT,
        })
  }

  /** The account's credit, for those on the allowlist: it is the owner's money. */
  private async balance(
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    const unavailable: Say = {
      operation: 'generation.balanceUnavailable',
      text: BALANCE_UNAVAILABLE_TEXT,
    }
    if (!(await this.settings.isAllowed(input.userId))) {
      return this.refuse(BALANCE_NOT_ALLOWED_TEXT, input, ctx)
    }
    if (!this.client.configured) return this.say(input, ctx, unavailable)

    let balanceUsd: number
    try {
      balanceUsd = (await this.client.getBalance()).balanceUsd
    } catch (error) {
      ctx.logger.warn({ error }, 'Could not read the MuAPI balance')
      return this.say(input, ctx, unavailable)
    }

    return this.say(input, ctx, {
      operation: 'generation.balance',
      text: formatBalance(balanceUsd),
      require: [formatUsd(balanceUsd)],
    })
  }
}
