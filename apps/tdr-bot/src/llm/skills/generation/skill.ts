import { AIMessage, SystemMessage } from '@langchain/core/messages'
import { Injectable } from '@nestjs/common'

import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { dropOrphanedToolMessages } from 'src/llm/conversation/trim'
import {
  Skill,
  SkillContext,
  SkillInput,
  SkillOutput,
} from 'src/llm/skills/skill.interface'

import {
  CATALOG_UNAVAILABLE_TEXT,
  closestFamilies,
  formatFamilies,
  formatModels,
  formatNoMatch,
  formatOverview,
  MAX_MODEL_LINES,
} from './format'
import {
  buildPlanPrompt,
  describeAttachments,
  GENERATION_SKILL_DESCRIPTION,
} from './prompts'
import { Plan, PlanSchema } from './schemas'

/** Messages before the latest one that the plan step reads. */
const PLAN_HISTORY = 4

const PLAN_TIMEOUT = { timeoutMs: 30000 }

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

const NOT_BUILT_TEXT = (what: string) =>
  `${what} isn't built yet, i can only list the image and video models for now.`

const normalise = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

/** The words of a listing request that can name a model or family. */
function listingQuery(plan: Plan): string | null {
  const words = (plan.listQuery ?? plan.modelQuery ?? '')
    .split(/\s+/)
    .filter(word => word && !LIST_NOISE.has(word.toLowerCase()))

  return words.length > 0 ? words.join(' ') : null
}

const reply = (text: string): SkillOutput => ({
  messages: [new AIMessage(text)],
  followUp: null,
})

/**
 * Generating and editing images and videos through MuAPI. This step reads the
 * message into a {@link Plan} and answers model listings from the catalog;
 * making, confirming, cancelling and checking jobs are placeholders.
 */
@Injectable()
export class GenerationSkill implements Skill {
  readonly id = 'generation'
  readonly description = GENERATION_SKILL_DESCRIPTION

  constructor(private readonly catalog: MuapiCatalogService) {}

  match({ message }: SkillInput): boolean {
    return GENERATION_MATCH.test(String(message.content))
  }

  async run(input: SkillInput, ctx: SkillContext): Promise<SkillOutput> {
    ctx.logger.log({ userId: input.userId }, 'Processing generation request')

    const plan = await this.plan(input, ctx)
    ctx.logger.debug({ plan }, 'Planned generation request')

    switch (plan.intent) {
      case 'list_models':
        return this.listModels(plan, ctx)
      case 'generate':
        return this.generate()
      case 'confirm':
        return this.confirm()
      case 'cancel':
        return this.cancel()
      case 'status':
        return this.status()
      case 'other':
        return { messages: [], followUp: null, reroute: true }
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

  // ── placeholders, replaced by the task that makes things ─────────────────

  private generate(): SkillOutput {
    return reply(NOT_BUILT_TEXT('making images and videos'))
  }

  private confirm(): SkillOutput {
    return reply(NOT_BUILT_TEXT('confirming a generation'))
  }

  private cancel(): SkillOutput {
    return reply(NOT_BUILT_TEXT('cancelling a generation'))
  }

  private status(): SkillOutput {
    return reply(NOT_BUILT_TEXT('checking a generation'))
  }
}
