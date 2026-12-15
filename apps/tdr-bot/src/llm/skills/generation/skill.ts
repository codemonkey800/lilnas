import {
  AIMessage,
  HumanMessage,
  SystemMessage,
} from '@langchain/core/messages'
import { Injectable } from '@nestjs/common'

import {
  CatalogModel,
  MuapiCatalogService,
} from 'src/generation/catalog/muapi-catalog.service'
import { TaskType } from 'src/generation/generation.types'
import { extractLinks } from 'src/generation/media/links'
import {
  describeFields,
  parseInputSpec,
} from 'src/generation/request/request-builder'
import {
  GenerationService,
  RequestResult,
} from 'src/generation/service/generation.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'
import { dropOrphanedToolMessages } from 'src/llm/conversation/trim'
import {
  Skill,
  SkillContext,
  SkillInput,
  SkillOutput,
} from 'src/llm/skills/skill.interface'

import {
  CANCELLED_TEXT,
  CATALOG_UNAVAILABLE_TEXT,
  closestFamilies,
  DETAILS_UNAVAILABLE_TEXT,
  EDITING_UNAVAILABLE_TEXT,
  formatAmbiguous,
  formatDefaultFallback,
  formatFamilies,
  formatIncapable,
  formatJobs,
  formatModelNotFound,
  formatModels,
  formatNeedsConfirmation,
  formatNoMatch,
  formatOverview,
  formatPreparing,
  formatSubmitted,
  GIVE_UP_TEXT,
  MAX_MODEL_LINES,
  MAX_REPLY_CHARS,
  NO_JOBS_TEXT,
  NO_MODELS_TEXT,
  NOT_CANCELLABLE_TEXT,
  NOTHING_WAITING_TEXT,
} from './format'
import { isNo, isYes, pickCandidate } from './parse'
import {
  buildFillPrompt,
  buildPlanPrompt,
  describeAttachments,
  GENERATION_SKILL_DESCRIPTION,
} from './prompts'
import {
  FillSchema,
  GenerationFollowUp,
  isGenerationFollowUp,
  PendingGeneration,
  Plan,
  PlanSchema,
} from './schemas'

/** Messages before the latest one that the plan step reads. */
const PLAN_HISTORY = 4

const PLAN_TIMEOUT = { timeoutMs: 30000 }
const FILL_TIMEOUT = { timeoutMs: 30000 }

/** Names MuAPI, or asks which image or video models exist. */
const GENERATION_MATCH = new RegExp(
  [
    '\\bmu-?api\\b',
    '^\\s*(?:what|which|list|show|tell\\s+me|any)\\b[^.?!]*\\b(?:image|video|animation)\\s+(?:\\w+\\s+){0,2}models?\\b',
  ].join('|'),
  'i',
)

/** Words in a listing request that describe price or quality, not a name. */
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
  'model',
  'models',
])

/** Task types this skill makes from text alone. */
const TEXT_TASK_TYPES: readonly TaskType[] = ['text-to-image', 'text-to-video']

/** URLs and bare web addresses; the fill step may never put one in a request. */
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+/gi

/** Longest prompt kept on the job row. */
const PROMPT_SUMMARY_CHARS = 200

const INVALID_TEXT = "i couldn't build a valid request from that."

const REROUTE: SkillOutput = { messages: [], followUp: null, reroute: true }

const normalise = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

/** The words of a listing request that can name a model or family. */
function listingQuery(plan: Plan): string | null {
  const words = (plan.listQuery ?? plan.modelQuery ?? '')
    .split(/\s+/)
    .filter(word => word && !LIST_NOISE.has(word.toLowerCase()))

  return words.length > 0 ? words.join(' ') : null
}

const reply = (
  text: string,
  followUp: GenerationFollowUp | null = null,
): SkillOutput => ({
  messages: [new AIMessage(text.slice(0, MAX_REPLY_CHARS))],
  followUp: followUp ? { data: followUp } : null,
})

const byPriceThenName = (a: CatalogModel, b: CatalogModel) =>
  a.costUsd - b.costUsd || a.name.localeCompare(b.name)

/** The model a request goes to, or the reply that ends the turn. */
type Chosen =
  | { kind: 'model'; model: CatalogModel; note?: string }
  | { kind: 'reply'; output: SkillOutput }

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
  ) {}

  match({ message }: SkillInput): boolean {
    return GENERATION_MATCH.test(String(message.content))
  }

  async run(input: SkillInput, ctx: SkillContext): Promise<SkillOutput> {
    ctx.logger.log({ userId: input.userId }, 'Processing generation request')

    if (isGenerationFollowUp(input.followUp)) {
      return this.continueFollowUp(input.followUp, input, ctx)
    }

    const plan = await this.plan(input, ctx)
    ctx.logger.debug({ plan }, 'Planned generation request')

    switch (plan.intent) {
      case 'list_models':
        return this.listModels(plan, ctx)
      case 'generate':
        return this.generate(plan, input, ctx)
      case 'confirm':
        return this.confirmWaiting(input)
      case 'cancel':
        return this.cancelWaiting(input)
      case 'status':
        return this.status(input)
      case 'other':
        return REROUTE
    }
  }

  private async plan(input: SkillInput, ctx: SkillContext): Promise<Plan> {
    const history = input.history
      .filter(message => !SystemMessage.isInstance(message))
      .slice(-PLAN_HISTORY)

    const { output } = await ctx.llm.call({
      operation: 'generation.plan',
      role: 'generation',
      messages: [
        buildPlanPrompt(describeAttachments(input.media, input.replyTo)),
        ...dropOrphanedToolMessages(history),
        input.message,
      ],
      schema: PlanSchema,
      overrides: PLAN_TIMEOUT,
    })

    return output
  }

  // ── listings ──────────────────────────────────────────────────────────────

  private async listModels(
    plan: Plan,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    try {
      return reply(await this.listing(plan))
    } catch (error) {
      ctx.logger.warn({ error }, 'Could not load the MuAPI catalog')
      return reply(CATALOG_UNAVAILABLE_TEXT)
    }
  }

  /** The listing text; throws when the catalog cannot be loaded. */
  private async listing(plan: Plan): Promise<string> {
    const taskType = plan.taskType ?? undefined
    const query = listingQuery(plan)

    if (!taskType && !query) return formatOverview(await this.catalog.list())

    const families = await this.catalog.families(taskType)
    let models = await this.catalog.list({
      taskType,
      query: query ?? undefined,
    })

    // Too many to list: a query that is exactly a family's name (the reply to
    // "ask for a family") narrows to that family, so the user is never sent
    // back to the same family list.
    const family = query
      ? families.find(entry => normalise(entry.family) === normalise(query))
      : undefined
    if (models.length > MAX_MODEL_LINES && family) {
      models = await this.catalog.list({ taskType, family: family.family })
    }
    const shownQuery = query ?? undefined

    if (models.length === 0) {
      return formatNoMatch(
        plan.taskType,
        query,
        closestFamilies(families, query ?? ''),
      )
    }
    if (models.length <= MAX_MODEL_LINES) {
      return formatModels(models, plan.taskType, shownQuery)
    }

    return taskType
      ? formatFamilies(models, plan.taskType, shownQuery)
      : formatOverview(models, shownQuery)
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
        )
      }
      if (isNo(text)) return this.cancelJob(followUp.jobId, input.userId)
      return REROUTE
    }

    const picked = pickCandidate(text, followUp.candidates)
    if (!picked) return REROUTE

    const chosen = await this.modelNamed(picked, ctx)
    if (chosen.kind === 'reply') return chosen.output
    return this.makeWith(chosen.model, followUp.pending, input, ctx)
  }

  // ── making things ─────────────────────────────────────────────────────────

  private async generate(
    plan: Plan,
    input: SkillInput,
    ctx: SkillContext,
  ): Promise<SkillOutput> {
    // A person who may not generate costs the plan call and nothing else.
    const refusal = await this.service.precheck(input.userId)
    if (refusal) return reply(refusal.message)

    const unsupported = this.refuseEditing(plan, input)
    if (unsupported) return unsupported

    const taskType = plan.taskType ?? 'text-to-image'
    const pending: PendingGeneration = {
      taskType,
      prompt: plan.prompt?.trim() || String(input.message.content).trim(),
      options: plan.options,
    }

    const chosen = await this.chooseModel(plan.modelQuery, pending, ctx)
    if (chosen.kind === 'reply') return chosen.output
    return this.makeWith(chosen.model, pending, input, ctx, chosen.note)
  }

  /**
   * This phase makes images and videos from text only. A message with media,
   * a reply to media, a link, or any other task type is answered here; the
   * task that adds editing replaces this method.
   */
  private refuseEditing(plan: Plan, input: SkillInput): SkillOutput | null {
    const taskType = plan.taskType ?? 'text-to-image'
    const hasMedia = (input.media?.length ?? 0) > 0
    const hasLink = extractLinks(String(input.message.content)).length > 0

    return hasMedia || hasLink || !TEXT_TASK_TYPES.includes(taskType)
      ? reply(EDITING_UNAVAILABLE_TEXT)
      : null
  }

  /** The user's named model, or the default for the task type. */
  private async chooseModel(
    query: string | null,
    pending: PendingGeneration,
    ctx: SkillContext,
  ): Promise<Chosen> {
    try {
      return query
        ? await this.resolveQuery(query, pending)
        : await this.defaultModel(pending.taskType)
    } catch (error) {
      ctx.logger.warn({ error }, 'Could not load the MuAPI catalog')
      return { kind: 'reply', output: reply(CATALOG_UNAVAILABLE_TEXT) }
    }
  }

  private async resolveQuery(
    query: string,
    pending: PendingGeneration,
  ): Promise<Chosen> {
    const resolution = await this.catalog.resolve(query, pending.taskType)

    switch (resolution.kind) {
      case 'exact':
        return { kind: 'model', model: resolution.model }
      case 'ambiguous':
        return {
          kind: 'reply',
          output: reply(formatAmbiguous(resolution.candidates), {
            stage: 'pick_model',
            candidates: resolution.candidates.map(model => model.name),
            pending,
          }),
        }
      case 'none':
        return {
          kind: 'reply',
          output: reply(formatModelNotFound(query, resolution.suggestions)),
        }
    }
  }

  private async defaultModel(taskType: TaskType): Promise<Chosen> {
    const { defaultModels } = await this.settings.get()
    const name = defaultModels[taskType]

    const found = name ? await this.catalog.get(name) : null
    if (found) return { kind: 'model', model: found }

    const [cheapest] = (await this.catalog.list({ taskType })).sort(
      byPriceThenName,
    )
    if (!cheapest) return { kind: 'reply', output: reply(NO_MODELS_TEXT) }

    return {
      kind: 'model',
      model: cheapest,
      note: name ? formatDefaultFallback(name, cheapest.name) : undefined,
    }
  }

  /** A model the user picked from a list, by its catalog name. */
  private async modelNamed(name: string, ctx: SkillContext): Promise<Chosen> {
    try {
      const model = await this.catalog.get(name)
      return model
        ? { kind: 'model', model }
        : {
            kind: 'reply',
            output: reply(formatModelNotFound(name, [])),
          }
    } catch (error) {
      ctx.logger.warn({ error }, 'Could not load the MuAPI catalog')
      return { kind: 'reply', output: reply(CATALOG_UNAVAILABLE_TEXT) }
    }
  }

  /** Fills the model's fields and asks the service to run it; one retry on invalid values. */
  private async makeWith(
    model: CatalogModel,
    pending: PendingGeneration,
    input: SkillInput,
    ctx: SkillContext,
    note?: string,
  ): Promise<SkillOutput> {
    let spec: ReturnType<typeof parseInputSpec>
    try {
      spec = parseInputSpec(await this.catalog.detail(model.name))
    } catch (error) {
      ctx.logger.warn({ error, model: model.name }, 'Could not load the model')
      return reply(DETAILS_UNAVAILABLE_TEXT(model.name))
    }

    const fields = spec.fields.filter(
      field => !field.media && !field.unsupportedMedia,
    )
    const allowed = new Set(fields.map(field => field.name))
    const described = describeFields(spec)

    let issues: { field: string; message: string }[] | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      const values = await this.fill(
        model,
        described,
        allowed,
        pending,
        issues,
        ctx,
      )

      const result = await this.service.request({
        user: { ...input.discord, userId: input.userId },
        guildId: input.guildId,
        channelId: input.channelId,
        taskType: model.taskType,
        model: model.name,
        values,
        inputs: [],
        promptSummary: pending.prompt
          .replace(/\s+/g, ' ')
          .slice(0, PROMPT_SUMMARY_CHARS),
      })

      if (result.kind !== 'invalid') return this.render(result, pending, note)
      issues = result.issues
    }

    ctx.logger.warn({ model: model.name, issues }, 'Fill stayed invalid')
    return reply(GIVE_UP_TEXT(model.name))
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
        const text = value
          .replace(URL_PATTERN, ' ')
          .replace(/ {2,}/g, ' ')
          .trim()
        if (text) values[name] = text
      } else {
        values[name] = value
      }
    }
    return values
  }

  /** The reply to a request's outcome, built in code. */
  private render(
    result: RequestResult,
    pending: PendingGeneration | null,
    note?: string,
  ): SkillOutput {
    const withNote = (text: string, followUp?: GenerationFollowUp) =>
      reply(note ? `${note}\n${text}` : text, followUp ?? null)

    switch (result.kind) {
      case 'submitted':
        return withNote(
          formatSubmitted(result.job.model, result.job.estimatedCostUsd),
        )
      case 'needs_confirmation':
        return withNote(
          formatNeedsConfirmation(
            result.job.model,
            result.costUsd,
            result.note,
          ),
          { stage: 'confirm', jobId: result.job.id },
        )
      case 'preparing':
        return withNote(formatPreparing(result.job.model))
      case 'refused':
      case 'error':
        return withNote(result.message)
      case 'incapable':
        return withNote(
          formatIncapable(result.reasons, result.alternatives),
          pending && result.alternatives.length > 0
            ? {
                stage: 'pick_model',
                candidates: result.alternatives.map(model => model.name),
                pending,
              }
            : undefined,
        )
      case 'invalid':
        return withNote(INVALID_TEXT)
    }
  }

  // ── confirm, cancel, status ───────────────────────────────────────────────

  /** A "yes" with no follow-up: the user's newest job waiting for one. */
  private async confirmWaiting(input: SkillInput): Promise<SkillOutput> {
    const job = await this.service.pendingConfirmation(
      input.userId,
      input.channelId,
    )
    if (!job) return reply(NOTHING_WAITING_TEXT)

    return this.render(await this.service.confirm(job.id, input.userId), null)
  }

  private async cancelWaiting(input: SkillInput): Promise<SkillOutput> {
    const job = await this.service.pendingConfirmation(
      input.userId,
      input.channelId,
    )
    if (!job) return reply(NOTHING_WAITING_TEXT)

    return this.cancelJob(job.id, input.userId)
  }

  private async cancelJob(jobId: string, userId: string): Promise<SkillOutput> {
    const cancelled = await this.service.cancel(jobId, userId)
    return reply(cancelled ? CANCELLED_TEXT : NOT_CANCELLABLE_TEXT)
  }

  private async status(input: SkillInput): Promise<SkillOutput> {
    const jobs = await this.service.recent(input.userId, input.channelId)
    return reply(jobs.length > 0 ? formatJobs(jobs) : NO_JOBS_TEXT)
  }
}
