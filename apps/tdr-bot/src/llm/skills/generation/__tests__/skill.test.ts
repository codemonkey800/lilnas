import {
  AIMessage,
  BaseMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages'
import { Logger } from '@nestjs/common'

import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { GenerationInputResolver } from 'src/generation/inputs/generation-input-resolver.service'
import { GenerationJobsRepository } from 'src/generation/jobs/generation-jobs.repository'
import { modelsResponse } from 'src/generation/muapi/__tests__/fixtures'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import {
  MuapiModel,
  muapiModelListSchema,
} from 'src/generation/muapi/muapi.schemas'
import { GenerationService } from 'src/generation/service/generation.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'
import { MAX_REPLY_CHARS } from 'src/llm/skills/generation/format'
import { Plan } from 'src/llm/skills/generation/schemas'
import { GenerationSkill } from 'src/llm/skills/generation/skill'
import { SkillInput } from 'src/llm/skills/skill.interface'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'
import type { MessageMedia } from 'src/messages/message-media'
import { PromptService } from 'src/messages/prompts/prompt.service'

const recorded = muapiModelListSchema.parse(modelsResponse)

const NULL_PLAN: Plan = {
  intent: 'list_models',
  taskType: null,
  specialJob: null,
  modelQuery: null,
  prompt: null,
  listQuery: null,
  options: {
    aspectRatio: null,
    durationSeconds: null,
    resolution: null,
    count: null,
  },
  inputs: [],
  steps: [],
}

const input = (text: string, extra: Partial<SkillInput> = {}): SkillInput => ({
  message: new HumanMessage(text),
  history: [],
  userId: 'u',
  channelId: 'c',
  guildId: 'g',
  discord: {} as SkillInput['discord'],
  ...extra,
})

/** `count` text-to-image models across three families. */
const manyImageModels = (count: number): MuapiModel[] =>
  Array.from({ length: count }, (_, i) => ({
    ...recorded.find(model => model.name === 'flux-schnell')!,
    name: `${['alpha', 'beta', 'gamma'][i % 3]}-text-to-image-${i}`,
    family: ['alpha', 'beta', 'gamma'][i % 3],
    costUsd: (i + 1) / 1000,
  }))

const setup = (models: MuapiModel[] | Error = recorded) => {
  const client = {
    listModels: jest.fn(async () => {
      if (models instanceof Error) throw models
      return models
    }),
  }
  const catalog = new MuapiCatalogService(client as unknown as MuapiClient)
  const llm = new FakeLlmClient()
  const logger = new Logger('test')
  const skill = new GenerationSkill(
    catalog,
    {} as unknown as GenerationService,
    {} as unknown as GenerationSettingsService,
    { getStyleNote: () => null } as unknown as PromptService,
    { available: async () => [] } as unknown as GenerationInputResolver,
    {} as unknown as GenerationJobsRepository,
    client as unknown as MuapiClient,
  )

  return {
    llm,
    skill,
    plan: (plan: Partial<Plan>) =>
      llm.script('generation.plan', { ...NULL_PLAN, ...plan }),
    run: (text: string, extra?: Partial<SkillInput>) =>
      skill.run(input(text, extra), { llm, logger }),
  }
}

/** The plan and fill calls; replies are voiced with the chat role. */
const workCalls = (llm: FakeLlmClient) =>
  llm.calls.filter(call => call.role === 'generation')

const textOf = (output: { messages: BaseMessage[] }) =>
  String(output.messages[0].content)

describe('GenerationSkill', () => {
  it('has the id and a description the router can read', () => {
    const { skill } = setup()

    expect(skill.id).toBe('generation')
    expect(skill.description).toMatch(/images and videos/)
    expect(skill.description).toMatch(/models and their prices/)
  })

  describe('match', () => {
    const { skill } = setup()
    const matches = (text: string) => skill.match(input(text))

    it.each([
      'what image models do you have',
      'which video edit models are there?',
      'list the video models',
      'show me image generation models',
      'what are the cheapest image models',
      'make me something with muapi',
      'Which MuAPI models can animate a picture',
    ])('matches "%s"', text => {
      expect(matches(text)).toBe(true)
    })

    it.each([
      'the image you sent earlier was pretty funny lol',
      'what is the best image format for photos',
      'what video did you watch last night',
      'which model of car is fastest',
      'make a picture of a cat',
      'remind me to render the video tomorrow',
    ])('does not match "%s"', text => {
      expect(matches(text)).toBe(false)
    })
  })

  describe('the plan step', () => {
    it('is one 30 s call with the generation role and the message last', async () => {
      const { llm, plan, run } = setup()
      plan({ intent: 'other' })

      await run('make a cat')

      expect(workCalls(llm)).toHaveLength(1)
      const call = workCalls(llm)[0]
      expect(call.operation).toBe('generation.plan')
      expect(call.role).toBe('generation')
      expect(call.overrides?.timeoutMs).toBe(30000)
      expect(call.messages[0]).toBeInstanceOf(SystemMessage)
      expect(call.messages.at(-1)?.content).toBe('make a cat')
    })

    it('sends the last four history messages without the system prompt or orphaned tool results', async () => {
      const { llm, plan, run } = setup()
      plan({ intent: 'other' })
      const history: BaseMessage[] = [
        new SystemMessage('chat system prompt'),
        new HumanMessage('one'),
        new AIMessage('two'),
        new ToolMessage({ content: 'orphan', tool_call_id: 'gone' }),
        new HumanMessage('three'),
        new AIMessage('four'),
      ]

      await run('now', { history })

      const sent = workCalls(llm)[0]
        .messages.slice(1, -1)
        .map(m => m.content)
      expect(sent).toEqual(['two', 'three', 'four'])
    })

    it('adds a line naming what is attached', async () => {
      const { llm, plan, run } = setup()
      plan({ intent: 'other' })
      const media: MessageMedia[] = [
        {
          origin: 'attachment',
          kind: 'image',
          url: 'https://cdn.discordapp.com/a.png',
          name: 'a.png',
          contentType: 'image/png',
          sizeBytes: 10,
          channelId: 'c',
          messageId: 'm',
          attachmentId: 'a',
        },
      ]

      await run('animate this', {
        media,
        replyTo: { messageId: 'r', content: 'a cat\nsleeping', fromBot: false },
      })

      const system = String(workCalls(llm)[0].messages[0].content)
      expect(system).toContain('The message has 1 image attached.')
      expect(system).toContain(
        'a reply to a message from another user, which says: "a cat sleeping"',
      )
      expect(system).not.toContain('a.png')
    })

    it('adds no attachment line when there is no media or reply', async () => {
      const { llm, plan, run } = setup()
      plan({ intent: 'other' })

      await run('hello')

      expect(String(workCalls(llm)[0].messages[0].content)).not.toMatch(
        /The message (has|replies)|is a reply to/,
      )
    })

    it('reroutes when the message is not about generating media', async () => {
      const { plan, run } = setup()
      plan({ intent: 'other' })

      expect(await run('the image was funny')).toEqual({
        messages: [],
        followUp: null,
        reroute: true,
      })
    })
  })

  describe('listings', () => {
    const list = async (plan: Partial<Plan>, models?: MuapiModel[] | Error) => {
      const t = setup(models)
      t.plan({ intent: 'list_models', ...plan })
      const text = textOf(await t.run('what models'))

      expect(text.length).toBeLessThanOrEqual(MAX_REPLY_CHARS)
      expect(workCalls(t.llm)).toHaveLength(1) // the plan only; no LLM writes the answer
      return text
    }

    it('with no task type and no query: a line per task type', async () => {
      const text = await list({})

      expect(text).toContain('- **text to image**: 7 models, from $0.003')
      expect(text).toContain('- **image to image**: 5 models, from $0.0078')
      expect(text).toContain('- **text to video**: 6 models, from $0.016')
      expect(text).toContain('- **image to video**: 6 models, from $0.06')
      expect(text).toContain('- **video to video**: 4 models, from $0.10')
      expect(text).toContain('ask for a kind')
      expect(text).not.toContain('3d')
    })

    it('with a task type that fits in a reply: one line each, cheapest first', async () => {
      const text = await list({ taskType: 'text-to-image' })
      const lines = text.split('\n')

      expect(lines[0]).toBe('text to image models:')
      expect(lines[1]).toBe('- **flux-schnell**: from $0.003')
      expect(lines).toHaveLength(8)
      expect(lines.at(-1)).toBe('- **flux-2-flex**: from $0.09')
    })

    it('with a task type that does not fit: families, cheapest first', async () => {
      const text = await list(
        { taskType: 'text-to-image' },
        manyImageModels(60),
      )

      expect(text).toContain('60 text to image models, by family')
      expect(text).toContain(
        [
          '- **alpha**: 20 models, from $0.001',
          '- **beta**: 20 models, from $0.002',
          '- **gamma**: 20 models, from $0.003',
        ].join('\n'),
      )
      expect(text).toContain('ask for a family to see its models')
    })

    it('with a family name as the query: the models of that family', async () => {
      const text = await list(
        { taskType: 'text-to-image', listQuery: 'beta' },
        manyImageModels(60),
      )

      expect(text.split('\n')).toHaveLength(21)
      expect(text).toMatch(
        /^text to image models matching "beta":\n- \*\*beta-text-to-image-1\*\*/,
      )
    })

    it('with a query across every task type: models with their kinds', async () => {
      const text = await list({ listQuery: 'flux' })

      expect(text).toContain('models matching "flux":')
      expect(text).toContain('- **flux-schnell** (text to image): from $0.003')
      expect(text).toContain('(text to video)')
      expect(text).not.toContain('flux-3-video-extend') // a special job
      expect(text).not.toContain('flux-3-image-to-image') // coming soon
    })

    it('finds a model by a loose query such as "happy horse"', async () => {
      const text = await list({
        taskType: 'video-to-video',
        listQuery: 'happy horse',
      })

      expect(text).toContain('- **happy-horse-1.1-video-edit**: from $0.70')
      expect(text).not.toContain('wan2.7')
    })

    it('takes the model the user named when there is no list query', async () => {
      const text = await list({ modelQuery: 'flux schnell' })

      expect(text).toContain('**flux-schnell**')
    })

    it('ignores price words in the list query', async () => {
      const text = await list({ taskType: 'text-to-image', listQuery: 'cheap' })

      expect(text.split('\n')).toHaveLength(8)
    })

    it('groups a query that does not fit by task type', async () => {
      const text = await list(
        { listQuery: 'text to image' },
        manyImageModels(60),
      )

      expect(text).toContain('60 models match "text to image"')
      expect(text).toContain('- **text to image**: 60 models')
    })

    it('says so and names the closest families when nothing matches', async () => {
      const text = await list({
        taskType: 'text-to-image',
        listQuery: 'banana unicorn',
      })

      expect(text).toContain(
        'i couldn\'t find any text to image models matching "banana unicorn"',
      )
      expect(text).toMatch(/one of these families: [a-z0-9., -]+\./)
    })

    it('never echoes mentions from the query', async () => {
      const text = await list({ listQuery: '@everyone zzz' })

      expect(text).not.toContain('@')
    })

    it('apologises, without a stack trace, when the catalog cannot be loaded', async () => {
      const text = await list({}, new Error('connect ECONNREFUSED 1.2.3.4:443'))

      expect(text).toBe(
        "sorry, i couldn't load the model list from muapi right now. try again in a bit.",
      )
    })
  })
})
