import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages'
import { Logger } from '@nestjs/common'

import {
  MuapiCatalogService,
  toCatalogModel,
} from 'src/generation/catalog/muapi-catalog.service'
import { GenerationInputResolver } from 'src/generation/inputs/generation-input-resolver.service'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import {
  modelDetailResponses,
  modelsResponse,
} from 'src/generation/muapi/__tests__/fixtures'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import {
  muapiModelDetailSchema,
  muapiModelListSchema,
} from 'src/generation/muapi/muapi.schemas'
import {
  GenerationDraft,
  GenerationService,
  RequestResult,
} from 'src/generation/service/generation.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'
import {
  BALANCE_NOT_ALLOWED_TEXT,
  BALANCE_UNAVAILABLE_TEXT,
  CATALOG_UNAVAILABLE_TEXT,
  NO_JOBS_TEXT,
  NOTHING_WAITING_TEXT,
} from 'src/llm/skills/generation/format'
import { Plan } from 'src/llm/skills/generation/schemas'
import { GenerationSkill } from 'src/llm/skills/generation/skill'
import { SkillInput } from 'src/llm/skills/skill.interface'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'
import { PromptService } from 'src/messages/prompts/prompt.service'

const recorded = muapiModelListSchema.parse(modelsResponse)

const EMPTY_OPTIONS: Plan['options'] = {
  aspectRatio: null,
  durationSeconds: null,
  resolution: null,
  count: null,
}

const GENERATE_PLAN: Plan = {
  intent: 'generate',
  taskType: 'text-to-image',
  specialJob: null,
  modelQuery: null,
  prompt: 'a fox in snow',
  listQuery: null,
  options: EMPTY_OPTIONS,
  inputs: [],
  steps: [],
}

const DEFAULT_MODELS = {
  'text-to-image': 'z-image-turbo',
  'image-to-image': 'flux-2-klein-4b-turbo-edit',
  'text-to-video': 'wan2.2-5b-fast-t2v',
  'image-to-video': 'seedance-pro-i2v-fast',
  'video-to-video': 'wan2.7-video-edit',
}

const job = (extra: Partial<GenerationJob> = {}): GenerationJob =>
  ({
    id: 'gen_1',
    userId: 'u',
    channelId: 'c',
    model: 'flux-schnell',
    status: 'submitted',
    estimatedCostUsd: 0.003,
    outputs: [],
    ...extra,
  }) as GenerationJob

const input = (text: string, extra: Partial<SkillInput> = {}): SkillInput => ({
  message: new HumanMessage(text),
  history: [],
  userId: 'u',
  channelId: 'c',
  guildId: 'g',
  discord: { userId: 'u', username: 'someone' },
  ...extra,
})

const fillOf = (
  prompt: string,
  extra: Record<string, string | number> = {},
) => ({
  values: [
    { name: 'prompt', value: prompt },
    ...Object.entries(extra).map(([name, value]) => ({ name, value })),
  ],
})

const setup = (
  options: { models?: Error; defaultModels?: Record<string, string> } = {},
) => {
  const client = {
    configured: true,
    getBalance: jest.fn(async () => ({ balanceUsd: 60.797008 })),
    listModels: jest.fn(async () => {
      if (options.models) throw options.models
      return recorded
    }),
    // Every model gets flux-schnell's schema under its own name.
    getModel: jest.fn(async (name: string) =>
      muapiModelDetailSchema.parse({
        ...modelDetailResponses['flux-schnell'],
        name,
      }),
    ),
  }
  const catalog = new MuapiCatalogService(client as unknown as MuapiClient)
  const service = {
    precheck: jest.fn(
      async (): Promise<{ reason: string; message: string } | null> => null,
    ),
    request: jest.fn<Promise<RequestResult>, [GenerationDraft]>(async () => ({
      kind: 'submitted',
      job: job(),
    })),
    confirm: jest.fn(async (): Promise<RequestResult> => ({
      kind: 'submitted',
      job: job(),
    })),
    cancel: jest.fn(async (): Promise<GenerationJob | null> => job()),
    pendingConfirmation: jest.fn(
      async (): Promise<GenerationJob | null> => null,
    ),
    recent: jest.fn(async (): Promise<GenerationJob[]> => []),
  }
  const settings = {
    get: jest.fn(async () => ({
      defaultModels: options.defaultModels ?? DEFAULT_MODELS,
    })),
    isAllowed: jest.fn(async () => true),
  }
  const llm = new FakeLlmClient()
  const logger = new Logger('test')
  const skill = new GenerationSkill(
    catalog,
    service as unknown as GenerationService,
    settings as unknown as GenerationSettingsService,
    { getStyleNote: () => null } as unknown as PromptService,
    { available: async () => [] } as unknown as GenerationInputResolver,
    {} as unknown as GenerationJobsRepository,
    client as unknown as MuapiClient,
  )

  llm.script('generation.fill', fillOf('a fox in snow'))

  return {
    client,
    llm,
    service,
    settings,
    plan: (plan: Partial<Plan>) =>
      llm.script('generation.plan', { ...GENERATE_PLAN, ...plan }),
    run: (text: string, extra?: Partial<SkillInput>) =>
      skill.run(input(text, extra), { llm, logger }),
  }
}

/** The plan and fill calls; replies are voiced with the chat role. */
const workCalls = (llm: FakeLlmClient) =>
  llm.calls.filter(call => call.role === 'generation')

const textOf = (output: { messages: BaseMessage[] }) =>
  String(output.messages[0].content)

const operations = (llm: FakeLlmClient) => workCalls(llm).map(c => c.operation)

describe('GenerationSkill, making things', () => {
  describe('the precheck', () => {
    it('is the whole reply, with no catalog and no fill call', async () => {
      const { client, llm, plan, run, service } = setup()
      plan({ modelQuery: 'flux schnell' })
      service.precheck.mockResolvedValue({
        reason: 'not_allowed',
        message: "you're not on the list for generating.",
      })

      const result = await run('make a fox')

      expect(textOf(result)).toBe("you're not on the list for generating.")
      expect(result.followUp).toBeNull()
      expect(service.precheck).toHaveBeenCalledWith('u')
      expect(operations(llm)).toEqual(['generation.plan'])
      expect(client.listModels).not.toHaveBeenCalled()
      expect(service.request).not.toHaveBeenCalled()
    })
  })

  describe('choosing the model', () => {
    it('goes on with an exact match', async () => {
      const { plan, run, service } = setup()
      plan({ modelQuery: 'flux schnell' })

      await run('make a fox with flux schnell')

      expect(service.request.mock.calls[0][0].model).toBe('flux-schnell')
    })

    it('asks "which one?" with a numbered list and a pick follow-up when ambiguous', async () => {
      const { llm, plan, run, service } = setup()
      plan({
        taskType: 'text-to-video',
        specialJob: null,
        modelQuery: 'gemini omni',
        prompt: 'waves',
        options: { ...EMPTY_OPTIONS, durationSeconds: 5 },
      })

      const result = await run('make a video of waves with gemini omni')

      const text = textOf(result)
      expect(text).toMatch(/^which one\?\n1\. \*\*gemini-omni/)
      expect(text).toMatch(/\n2\. \*\*gemini-omni.*\*\*: from \$/)
      expect(result.followUp).toEqual({
        data: {
          stage: 'pick_model',
          candidates: expect.arrayContaining([
            'gemini-omni-text-to-video',
            'gemini-omni-flash-1-1-text-to-video',
          ]),
          pending: {
            taskType: 'text-to-video',
            prompt: 'waves',
            options: { ...EMPTY_OPTIONS, durationSeconds: 5 },
          },
        },
      })
      expect(operations(llm)).toEqual(['generation.plan'])
      expect(service.request).not.toHaveBeenCalled()
    })

    it('says the model was not found, offers what there is and stops', async () => {
      const { llm, plan, run, service } = setup()
      plan({ modelQuery: 'zzzqqq' })

      const result = await run('make a fox with zzzqqq')

      const text = textOf(result)
      expect(text).toContain(`i couldn't find a model called "zzzqqq"`)
      expect(text).toContain('1. **flux-schnell**: from $0.003')
      expect(result.followUp).toMatchObject({
        data: { stage: 'pick_model', pending: { prompt: 'a fox in snow' } },
      })
      expect(operations(llm)).toEqual(['generation.plan'])
      expect(service.request).not.toHaveBeenCalled()
    })

    it('uses the default model for the task type with no model named', async () => {
      const { plan, run, service } = setup()
      plan({})

      await run('make a fox')

      expect(service.request.mock.calls[0][0].model).toBe('z-image-turbo')
      expect(service.request.mock.calls[0][0].taskType).toBe('text-to-image')
    })

    it('uses the text-to-video default for a video', async () => {
      const { plan, run, service } = setup()
      plan({ taskType: 'text-to-video', prompt: 'waves' })

      await run('make a video of waves')

      expect(service.request.mock.calls[0][0].model).toBe('wan2.2-5b-fast-t2v')
    })

    it('defaults a missing task type to text-to-image', async () => {
      const { plan, run, service } = setup()
      plan({ taskType: null })

      await run('make a fox')

      expect(service.request.mock.calls[0][0].model).toBe('z-image-turbo')
    })

    it('falls back to the cheapest model of the task type and says which', async () => {
      const { plan, run, service } = setup({
        defaultModels: { ...DEFAULT_MODELS, 'text-to-image': 'gone-model' },
      })
      plan({})

      const result = await run('make a fox')

      expect(service.request.mock.calls[0][0].model).toBe('flux-schnell')
      expect(textOf(result)).toBe(
        "the default model gone-model isn't available any more, so i'm using the cheapest one, flux-schnell.\non it: flux-schnell, about $0.003. i'll post it here when it's done.",
      )
    })

    it('apologises when the catalog cannot be loaded', async () => {
      const { plan, run, service } = setup({ models: new Error('down') })
      plan({ modelQuery: 'flux' })

      expect(textOf(await run('make a fox'))).toBe(CATALOG_UNAVAILABLE_TEXT)
      expect(service.request).not.toHaveBeenCalled()
    })
  })

  describe('the fill step', () => {
    it('is one 30 s generation call with the model, fields, options and prompt', async () => {
      const { llm, plan, run } = setup()
      plan({
        taskType: 'text-to-video',
        prompt: 'waves at dusk',
        options: {
          aspectRatio: '16:9',
          durationSeconds: 5,
          resolution: '720p',
          count: 2,
        },
      })

      await run('make a 5 second video of waves at dusk')

      const fill = workCalls(llm).find(c => c.operation === 'generation.fill')!
      expect(fill.role).toBe('generation')
      expect(fill.overrides?.timeoutMs).toBe(30000)
      const system = String(fill.messages[0].content)
      expect(system).toContain('wan2.2-5b-fast-t2v')
      expect(system).toContain('- prompt (string, required)')
      expect(system).toContain('- width (integer')
      expect(system).toContain('aspect ratio: 16:9')
      expect(system).toContain('length: 5 seconds')
      expect(system).toContain('resolution: 720p')
      expect(system).toContain('number of results: 2')
      expect(system).toMatch(/wording|style/)
      expect(system).toContain('Never write a URL')
      expect(fill.messages.at(-1)?.content).toBe('waves at dusk')
    })

    it('leaves the options block out when the user gave none', async () => {
      const { llm, plan, run } = setup()
      plan({})

      await run('make a fox')

      const system = String(workCalls(llm)[1].messages[0].content)
      expect(system).not.toContain('also asked for these settings')
    })

    it('puts the filled values in the draft with no inputs', async () => {
      const { llm, plan, run, service } = setup()
      plan({})
      llm.script('generation.fill', fillOf('a fox in the snow', { width: 512 }))

      await run('make a fox')

      const draft = service.request.mock.calls[0][0]
      expect(draft.values).toEqual({ prompt: 'a fox in the snow', width: 512 })
      expect(draft.inputs).toEqual([])
      expect(draft.user).toEqual({ userId: 'u', username: 'someone' })
      expect(draft.guildId).toBe('g')
      expect(draft.channelId).toBe('c')
      expect(draft.promptSummary).toBe('a fox in snow')
    })

    it('carries the id of the message that asked as requestMessageId', async () => {
      const { plan, run, service } = setup()
      plan({})

      await run('make a fox', { messageId: 'req1' })

      expect(service.request.mock.calls[0][0].requestMessageId).toBe('req1')
    })

    it('leaves requestMessageId unset outside Discord', async () => {
      const { plan, run, service } = setup()
      plan({})

      await run('make a fox')

      expect(service.request.mock.calls[0][0].requestMessageId).toBeUndefined()
    })

    it('drops media fields, unknown fields and null values', async () => {
      const { client, llm, plan, run, service } = setup()
      plan({})
      client.getModel.mockImplementation(async (name: string) =>
        muapiModelDetailSchema.parse({
          ...modelDetailResponses['flux-schnell'],
          name,
          input_schema: {
            schemas: {
              input_data: {
                properties: {
                  prompt: { type: 'string' },
                  image_url: { type: 'string', field: 'image' },
                  width: { type: 'int' },
                },
                required: ['prompt'],
              },
            },
          },
        }),
      )
      llm.script('generation.fill', {
        values: [
          { name: 'prompt', value: 'a fox' },
          { name: 'image_url', value: 'a.png' },
          { name: 'nonsense', value: 'x' },
          { name: 'width', value: null },
        ],
      })

      await run('make a fox')

      const system = String(workCalls(llm)[1].messages[0].content)
      expect(system).not.toContain('image_url')
      expect(service.request.mock.calls[0][0].values).toEqual({
        prompt: 'a fox',
      })
    })

    it('never lets a URL through, in a media field or inside the prompt', async () => {
      const { llm, plan, run, service } = setup()
      plan({})
      llm.script('generation.fill', {
        values: [
          {
            name: 'prompt',
            value:
              'a fox see https://evil.example/x.png and www.evil.example/y',
          },
          { name: 'image_url', value: 'https://evil.example/z.png' },
          { name: 'images_list', value: 'http://evil.example/a.png' },
        ],
      })

      await run('make a fox')

      const draft = service.request.mock.calls[0][0]
      expect(draft.values).toEqual({ prompt: 'a fox see and' })
      expect(draft.inputs).toEqual([])
      expect(JSON.stringify(draft)).not.toContain('evil')
    })
  })

  describe('invalid values', () => {
    const invalid: RequestResult = {
      kind: 'invalid',
      issues: [{ field: 'width', message: 'must be at most 2048' }],
    }

    it('runs the fill step once more with the issues, then goes on', async () => {
      const { llm, plan, run, service } = setup()
      plan({})
      service.request.mockResolvedValueOnce(invalid)

      const result = await run('make a fox')

      expect(operations(llm)).toEqual([
        'generation.plan',
        'generation.fill',
        'generation.fill',
      ])
      expect(String(workCalls(llm)[1].messages[0].content)).not.toContain(
        'rejected',
      )
      const retry = String(workCalls(llm)[2].messages[0].content)
      expect(retry).toContain('rejected')
      expect(retry).toContain('- width: must be at most 2048')
      expect(service.request).toHaveBeenCalledTimes(2)
      expect(textOf(result)).toContain('on it:')
    })

    it('gives up with a plain message after the second invalid answer', async () => {
      const { llm, plan, run, service } = setup()
      plan({})
      service.request.mockResolvedValue(invalid)

      const result = await run('make a fox')

      expect(service.request).toHaveBeenCalledTimes(2)
      expect(operations(llm).filter(o => o === 'generation.fill')).toHaveLength(
        2,
      )
      expect(textOf(result)).toBe(
        "i couldn't work out valid settings for z-image-turbo from that. try rewording it, or ask for a different model.",
      )
      expect(result.followUp).toBeNull()
    })
  })

  describe('the reply', () => {
    const replyFor = async (result: RequestResult) => {
      const t = setup()
      t.plan({})
      t.service.request.mockResolvedValue(result)
      return t.run('make a fox')
    }

    it('submitted', async () => {
      const result = await replyFor({
        kind: 'submitted',
        job: job({ model: 'z-image-turbo', estimatedCostUsd: 0.007 }),
      })

      expect(textOf(result)).toBe(
        "on it: z-image-turbo, about $0.007. i'll post it here when it's done.",
      )
      expect(result.followUp).toBeNull()
    })

    it('submitted, with no known cost', async () => {
      const result = await replyFor({
        kind: 'submitted',
        job: job({ estimatedCostUsd: null }),
      })

      expect(textOf(result)).toBe(
        "on it: flux-schnell. i'll post it here when it's done.",
      )
    })

    it('needs_confirmation, with a note and a confirm follow-up', async () => {
      const result = await replyFor({
        kind: 'needs_confirmation',
        job: job({ id: 'gen_9', model: 'wan2.2-5b-fast-t2v' }),
        costUsd: 0.4,
        note: 'the length is a guess.',
      })

      expect(textOf(result)).toBe(
        "that'll cost about $0.40 with wan2.2-5b-fast-t2v. the length is a guess. reply **yes** to run it or **no** to cancel.",
      )
      expect(result.followUp).toEqual({
        data: { stage: 'confirm', jobId: 'gen_9' },
      })
    })

    it('needs_confirmation, without a note', async () => {
      const result = await replyFor({
        kind: 'needs_confirmation',
        job: job({ id: 'gen_9' }),
        costUsd: 0.4,
      })

      expect(textOf(result)).toBe(
        "that'll cost about $0.40 with flux-schnell. reply **yes** to run it or **no** to cancel.",
      )
    })

    it.each([
      {
        kind: 'refused' as const,
        reason: 'cap',
        message: 'daily cap reached.',
      },
      { kind: 'error' as const, message: 'muapi said no.' },
    ])('$kind is the message as given', async result => {
      const output = await replyFor(result)

      expect(textOf(output)).toBe(result.message)
      expect(output.followUp).toBeNull()
    })

    it('incapable lists the reasons and numbers the alternatives with a pick follow-up', async () => {
      const t = setup()
      t.plan({})
      const alternatives = recorded
        .filter(m => ['flux-schnell', 'flux-dev'].includes(m.name))
        .map(m => toCatalogModel(m)!)
      t.service.request.mockResolvedValue({
        kind: 'incapable',
        reasons: ['that model needs an image.'],
        alternatives,
      })

      const result = await t.run('make a fox')

      const text = textOf(result)
      expect(text).toContain('that model needs an image.')
      expect(text).toMatch(
        /\n1\. \*\*flux-\w+\*\*: from \$0\.\d+\n2\. \*\*flux-/,
      )
      expect(result.followUp).toEqual({
        data: {
          stage: 'pick_model',
          candidates: alternatives.map(model => model.name),
          pending: {
            taskType: 'text-to-image',
            prompt: 'a fox in snow',
            options: EMPTY_OPTIONS,
          },
        },
      })
    })

    it('incapable with no alternatives has no follow-up', async () => {
      const result = await replyFor({
        kind: 'incapable',
        reasons: ['nope.'],
        alternatives: [],
      })

      expect(textOf(result)).toBe('nope.')
      expect(result.followUp).toBeNull()
    })

    it('preparing', async () => {
      const result = await replyFor({ kind: 'preparing', job: job() })

      expect(textOf(result)).toBe(
        "fetching the video from that link first, i'll come back with the price.",
      )
    })
  })
})

describe('GenerationSkill, follow-ups', () => {
  const pending = {
    taskType: 'text-to-video' as const,
    prompt: 'waves',
    options: { ...EMPTY_OPTIONS, durationSeconds: 5 },
  }
  const pick = (candidates: string[]) => ({
    stage: 'pick_model' as const,
    candidates,
    pending,
  })
  const CANDIDATES = ['gemini-omni-text-to-video', 'wan2.2-5b-fast-t2v']

  describe('confirm', () => {
    const followUp = { stage: 'confirm', jobId: 'gen_7' }

    it.each(['yes', 'Yeah!', 'do it', 'y'])(
      'runs the job on "%s", with no plan call',
      async text => {
        const { llm, run, service } = setup()
        service.confirm.mockResolvedValue({
          kind: 'submitted',
          job: job({ id: 'gen_7' }),
        })

        const result = await run(text, { followUp })

        expect(service.confirm).toHaveBeenCalledWith('gen_7', 'u')
        expect(textOf(result)).toContain('on it: flux-schnell')
        expect(result.followUp).toBeNull()
        expect(workCalls(llm)).toHaveLength(0)
      },
    )

    it('a "yes" confirms the existing job and creates no second one', async () => {
      const { run, service } = setup()

      await run('yes', { messageId: 'yes1', followUp })

      expect(service.confirm).toHaveBeenCalledWith('gen_7', 'u')
      expect(service.request).not.toHaveBeenCalled()
    })

    it('passes on a refusal from the service', async () => {
      const { run, service } = setup()
      service.confirm.mockResolvedValue({
        kind: 'refused',
        reason: 'cap',
        message: 'daily cap reached.',
      })

      expect(textOf(await run('yes', { followUp }))).toBe('daily cap reached.')
    })

    it.each(['no', 'nope', 'cancel it', 'never mind'])(
      'cancels the job on "%s" and says so',
      async text => {
        const { llm, run, service } = setup()

        const result = await run(text, { followUp })

        expect(service.cancel).toHaveBeenCalledWith('gen_7', 'u')
        expect(service.confirm).not.toHaveBeenCalled()
        expect(textOf(result)).toBe('ok, cancelled. nothing was charged.')
        expect(result.followUp).toBeNull()
        expect(workCalls(llm)).toHaveLength(0)
      },
    )

    it('says so when the job can no longer be cancelled', async () => {
      const { run, service } = setup()
      service.cancel.mockResolvedValue(null)

      expect(textOf(await run('no', { followUp }))).toContain(
        "can't be cancelled",
      )
    })

    it('reroutes on anything else and leaves the job alone', async () => {
      const { llm, run, service } = setup()

      const result = await run("what's the weather", { followUp })

      expect(result).toEqual({ messages: [], followUp: null, reroute: true })
      expect(service.confirm).not.toHaveBeenCalled()
      expect(service.cancel).not.toHaveBeenCalled()
      expect(workCalls(llm)).toHaveLength(0)
    })
  })

  describe('pick_model', () => {
    it.each([
      ['a number', '2', 'wan2.2-5b-fast-t2v'],
      ['an ordinal', 'the second one', 'wan2.2-5b-fast-t2v'],
      ['the first ordinal', 'first', 'gemini-omni-text-to-video'],
      ['a name', 'gemini-omni-text-to-video', 'gemini-omni-text-to-video'],
      [
        'a name in a sentence',
        'use WAN2.2-5B-fast-t2v please',
        'wan2.2-5b-fast-t2v',
      ],
    ])('continues with the model picked by %s', async (_name, text, model) => {
      const { llm, run, service } = setup()
      llm.script('generation.fill', fillOf('big waves'))

      const result = await run(text, { followUp: pick(CANDIDATES) })

      expect(operations(llm)).toEqual(['generation.fill']) // no plan call
      const fill = workCalls(llm)[0]
      expect(String(fill.messages[0].content)).toContain(model)
      expect(String(fill.messages[0].content)).toContain('length: 5 seconds')
      expect(fill.messages.at(-1)?.content).toBe('waves')
      const draft = service.request.mock.calls[0][0]
      expect(draft.model).toBe(model)
      expect(draft.values).toEqual({ prompt: 'big waves' })
      expect(textOf(result)).toContain('on it:')
    })

    it.each(['what is the weather', '3', '0', 'the tenth one'])(
      'reroutes on "%s"',
      async text => {
        const { llm, run, service } = setup()

        const result = await run(text, { followUp: pick(CANDIDATES) })

        expect(result).toEqual({ messages: [], followUp: null, reroute: true })
        expect(workCalls(llm)).toHaveLength(0)
        expect(service.request).not.toHaveBeenCalled()
      },
    )

    it('remembers the request message when it asks "which one?"', async () => {
      const { plan, run } = setup()
      plan({
        taskType: 'text-to-video',
        specialJob: null,
        modelQuery: 'gemini omni',
        prompt: 'waves',
      })

      const result = await run('make a video of waves with gemini omni', {
        messageId: 'req1',
      })

      expect(result.followUp).toEqual({
        data: expect.objectContaining({
          stage: 'pick_model',
          pending: expect.objectContaining({ requestMessageId: 'req1' }),
        }),
      })
    })

    it('creates the job with the original request id, not the pick message id', async () => {
      const { llm, run, service } = setup()
      llm.script('generation.fill', fillOf('big waves'))

      await run('2', {
        messageId: 'pick1',
        followUp: {
          ...pick(CANDIDATES),
          pending: { ...pending, requestMessageId: 'req1' },
        },
      })

      expect(service.request).toHaveBeenCalledTimes(1)
      expect(service.request.mock.calls[0][0].requestMessageId).toBe('req1')
    })

    it('falls back to the pick message id for a follow-up saved without one', async () => {
      const { llm, run, service } = setup()
      llm.script('generation.fill', fillOf('big waves'))

      await run('2', { messageId: 'pick1', followUp: pick(CANDIDATES) })

      expect(service.request.mock.calls[0][0].requestMessageId).toBe('pick1')
    })

    it('keeps the request id when the pick is itself incapable and asks again', async () => {
      const { llm, run, service } = setup()
      llm.script('generation.fill', fillOf('big waves'))
      service.request.mockResolvedValueOnce({
        kind: 'incapable',
        reasons: ['no'],
        alternatives: [],
      } as unknown as RequestResult)

      await run('2', {
        messageId: 'pick1',
        followUp: {
          ...pick(CANDIDATES),
          pending: { ...pending, requestMessageId: 'req1' },
        },
      })

      expect(service.request.mock.calls[0][0].requestMessageId).toBe('req1')
    })

    it('says so when the picked model has left the catalog', async () => {
      const { run, service } = setup()

      const result = await run('1', { followUp: pick(['gone-model']) })

      expect(textOf(result)).toContain(
        `couldn't find a model called "gone-model"`,
      )
      expect(service.request).not.toHaveBeenCalled()
    })
  })

  it('plans normally when the follow-up is not ours', async () => {
    const { llm, plan, run } = setup()
    plan({ intent: 'other' })

    const result = await run('yes', { followUp: { stage: 'create' } })

    expect(operations(llm)).toEqual(['generation.plan'])
    expect(result.reroute).toBe(true)
  })
})

describe('GenerationSkill, confirm, cancel and status without a follow-up', () => {
  it('a late yes confirms the job waiting in the channel', async () => {
    const { plan, run, service } = setup()
    plan({ intent: 'confirm', prompt: null })
    service.pendingConfirmation.mockResolvedValue(job({ id: 'gen_3' }))

    const result = await run('yes go ahead')

    expect(service.pendingConfirmation).toHaveBeenCalledWith('u', 'c')
    expect(service.confirm).toHaveBeenCalledWith('gen_3', 'u')
    expect(textOf(result)).toContain('on it:')
  })

  it('a late yes creates no second job', async () => {
    const { plan, run, service } = setup()
    plan({ intent: 'confirm', prompt: null })
    service.pendingConfirmation.mockResolvedValue(job({ id: 'gen_3' }))

    await run('yes go ahead', { messageId: 'yes1' })

    expect(service.confirm).toHaveBeenCalledTimes(1)
    expect(service.request).not.toHaveBeenCalled()
  })

  it('a late yes with nothing waiting says so', async () => {
    const { plan, run, service } = setup()
    plan({ intent: 'confirm' })

    expect(textOf(await run('yes'))).toBe(NOTHING_WAITING_TEXT)
    expect(service.confirm).not.toHaveBeenCalled()
  })

  it('cancels the job waiting in the channel', async () => {
    const { plan, run, service } = setup()
    plan({ intent: 'cancel' })
    service.pendingConfirmation.mockResolvedValue(job({ id: 'gen_3' }))

    const result = await run('cancel that')

    expect(service.cancel).toHaveBeenCalledWith('gen_3', 'u')
    expect(textOf(result)).toBe('ok, cancelled. nothing was charged.')
  })

  it('cancel with nothing waiting says so', async () => {
    const { plan, run, service } = setup()
    plan({ intent: 'cancel' })

    expect(textOf(await run('cancel that'))).toBe(NOTHING_WAITING_TEXT)
    expect(service.cancel).not.toHaveBeenCalled()
  })

  describe('status', () => {
    it('lists recent jobs: model, state, cost and the link when done', async () => {
      const { plan, run, service } = setup()
      plan({ intent: 'status' })
      service.recent.mockResolvedValue([
        job({
          model: 'z-image-turbo',
          status: 'completed',
          estimatedCostUsd: 0.007,
          outputs: [
            {
              publicUrl: 'https://storage.lilnas.io/gen/a.png',
            } as GenerationJob['outputs'][number],
          ],
        }),
        job({
          model: 'wan2.2-5b-fast-t2v',
          status: 'submitted',
          estimatedCostUsd: 0.4,
        }),
        job({
          model: 'flux-schnell',
          status: 'awaiting_confirmation',
          estimatedCostUsd: 0.5,
        }),
        job({ model: 'flux-dev', status: 'failed', estimatedCostUsd: null }),
      ])

      const result = await run('is it done')

      expect(service.recent).toHaveBeenCalledWith('u', 'c')
      expect(textOf(result)).toBe(
        [
          'your recent generations here:',
          '- **z-image-turbo**: done — about $0.007 — https://storage.lilnas.io/gen/a.png',
          '- **wan2.2-5b-fast-t2v**: being made — about $0.40',
          '- **flux-schnell**: waiting for your yes — about $0.50',
          '- **flux-dev**: failed',
        ].join('\n'),
      )
      expect(result.followUp).toBeNull()
    })

    it('says so when there are none', async () => {
      const { plan, run } = setup()
      plan({ intent: 'status' })

      expect(textOf(await run('how is my video'))).toBe(NO_JOBS_TEXT)
    })
  })
})

describe('GenerationSkill, the account balance', () => {
  const ask = (t: ReturnType<typeof setup>) => {
    t.plan({ intent: 'balance', prompt: null })
    return t.run('how much do I have left on muapi?')
  }

  it('tells an allowed user what is left', async () => {
    const t = setup()

    expect(textOf(await ask(t))).toBe(
      "there's $60.80 left on the muapi account.",
    )
    expect(t.settings.isAllowed).toHaveBeenCalledWith('u')
    expect(t.service.precheck).not.toHaveBeenCalled()
  })

  it('does not read it for a user who may not generate', async () => {
    const t = setup()
    t.settings.isAllowed.mockResolvedValue(false)

    expect(textOf(await ask(t))).toBe(BALANCE_NOT_ALLOWED_TEXT)
    expect(t.client.getBalance).not.toHaveBeenCalled()
  })

  it('says so when MuAPI cannot be read', async () => {
    const t = setup()
    t.client.getBalance.mockRejectedValue(new Error('timeout'))

    expect(textOf(await ask(t))).toBe(BALANCE_UNAVAILABLE_TEXT)
  })

  it('says so when there is no key', async () => {
    const t = setup()
    t.client.configured = false

    expect(textOf(await ask(t))).toBe(BALANCE_UNAVAILABLE_TEXT)
    expect(t.client.getBalance).not.toHaveBeenCalled()
  })
})

describe('the replies are plain AI messages', () => {
  it('has one AIMessage per reply', async () => {
    const { plan, run } = setup()
    plan({})

    const result = await run('make a fox')

    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toBeInstanceOf(AIMessage)
  })
})
