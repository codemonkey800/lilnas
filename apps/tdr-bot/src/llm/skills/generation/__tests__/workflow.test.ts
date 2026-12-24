/**
 * Requests as people type them, against the whole recorded catalog: which
 * models are used, asked about and listed.
 */
import { AIMessage, HumanMessage } from '@langchain/core/messages'
import { Logger } from '@nestjs/common'

import {
  catalogDetails,
  catalogModels,
} from 'src/generation/catalog/__tests__/fixtures'
import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { GenerationInput } from 'src/generation/generation.types'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { GenerationDraft } from 'src/generation/service/generation.service'
import { MAX_REPLY_CHARS } from 'src/llm/skills/generation/format'
import {
  GenerationFollowUp,
  isGenerationFollowUp,
  Plan,
} from 'src/llm/skills/generation/schemas'
import { GenerationSkill } from 'src/llm/skills/generation/skill'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'

const attached = (
  ref: string,
  kind: 'image' | 'video' = 'image',
): GenerationInput => ({
  ref,
  kind,
  source: 'attachment',
  name: `${ref}.file`,
  url: `https://cdn.discordapp.com/${ref}`,
})
const AVAILABLE = [attached('A1'), attached('A2'), attached('V1', 'video')]

const PLAN: Plan = {
  intent: 'generate',
  taskType: 'image-to-image',
  specialJob: null,
  modelQuery: null,
  prompt: 'make the sky green',
  listQuery: null,
  options: {
    aspectRatio: null,
    durationSeconds: null,
    resolution: null,
    count: null,
  },
  inputs: [{ ref: 'A1', use: 'source' }],
  steps: [],
}

const DEFAULT_MODELS = {
  'text-to-image': 'z-image-turbo',
  'image-to-image': 'flux-2-klein-4b-turbo-edit',
  'text-to-video': 'wan2.2-5b-fast-t2v',
  'image-to-video': 'seedance-pro-i2v-fast',
  'video-to-video': 'wan2.7-video-edit',
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined)
})

async function ask(plan: Partial<Plan>, followUp?: GenerationFollowUp) {
  const catalog = new MuapiCatalogService({
    listModels: async () => catalogDetails,
    getModel: async (name: string) =>
      catalogDetails.find(model => model.name === name)!,
  } as unknown as MuapiClient)
  catalog.onApplicationBootstrap()
  // until every schema is in, as it is seconds after the bot starts
  for (let i = 0; i < 300; i++) await new Promise(r => setImmediate(r))

  const drafts: GenerationDraft[] = []
  const llm = new FakeLlmClient()
  llm.script('generation.plan', { ...PLAN, ...plan })
  llm.script('generation.fill', {
    values: [{ name: 'prompt', value: 'make the sky green' }],
  })
  const skill = new GenerationSkill(
    catalog,
    {
      precheck: async () => null,
      request: async (draft: GenerationDraft) => {
        drafts.push(draft)
        return {
          kind: 'submitted',
          job: { id: 'g', model: draft.model, estimatedCostUsd: 0.1 },
        }
      },
    } as never,
    { get: async () => ({ defaultModels: DEFAULT_MODELS }) } as never,
    { getStyleNote: () => null } as never,
    { available: async () => AVAILABLE } as never,
    {} as never,
    {} as never,
  )
  const output = await skill.run(
    {
      message: new HumanMessage(followUp ? '1' : 'please'),
      history: [],
      userId: 'u',
      channelId: 'c',
      guildId: 'g',
      discord: { userId: 'u', username: 'someone' },
      followUp,
    },
    { llm, logger: new Logger('test') },
  )
  const text = String((output.messages[0] as AIMessage).content)
  expect(text.length).toBeLessThanOrEqual(MAX_REPLY_CHARS)

  const data = output.followUp?.data
  return {
    text,
    used: drafts.map(draft => draft.model),
    drafts,
    followUp: isGenerationFollowUp(data) ? data : undefined,
    /** The names in the reply's list, in order. */
    listed: [...text.matchAll(/^(?:-|\d+\.) \*\*(.+?)\*\*/gm)].map(m => m[1]),
  }
}

const jobOf = (name: string) =>
  catalogModels.find(model => model.name === name)?.job

describe('nano banana', () => {
  it('lists every editor for an edit, and carries on with the one picked', async () => {
    const asked = await ask({ modelQuery: 'nano banana' })

    expect(asked.used).toEqual([])
    expect([...asked.listed].sort()).toEqual([
      'nano-banana-2-1-edit',
      'nano-banana-2-edit',
      'nano-banana-2-lite-edit',
      'nano-banana-3-edit',
      'nano-banana-3-edit-cheap',
      'nano-banana-edit',
      'nano-banana-pro-edit',
    ])

    const picked = await ask({}, asked.followUp)
    expect(picked.used).toEqual([asked.listed[0]])
    expect(picked.drafts[0].inputs).toMatchObject([
      { ref: 'A1', use: 'source' },
    ])
  })

  it('lists every generator for a new image', async () => {
    const asked = await ask({
      taskType: 'text-to-image',
      modelQuery: 'nano banana',
      inputs: [],
    })

    expect(asked.listed).toHaveLength(7)
    expect(asked.listed.every(name => jobOf(name) === 'text-to-image')).toBe(
      true,
    )
  })

  it('uses "nano banana 3 cheap" directly, as an editor', async () => {
    expect((await ask({ modelQuery: 'nano banana 3 cheap' })).used).toEqual([
      'nano-banana-3-edit-cheap',
    ])
  })

  it('says why the exact name will not do, and lists the editors', async () => {
    const asked = await ask({ modelQuery: 'nano-banana' })

    expect(asked.used).toEqual([])
    expect(asked.text).toContain('nano-banana takes no source image.')
    expect(asked.listed).toHaveLength(7)
  })
})

describe('other families', () => {
  it('names the families that can when the one asked for cannot', async () => {
    const { text, used, listed } = await ask({ modelQuery: 'veo' })

    expect(used).toEqual([])
    expect(listed).toEqual([])
    expect(text).toContain('no "veo" model can edit an image.')
    expect(text).toMatch(/these families can: .*flux.*nano banana/)
  })

  it('edits videos with video editors only', async () => {
    const { listed } = await ask({
      taskType: 'video-to-video',
      modelQuery: 'seedance',
      inputs: [{ ref: 'V1', use: 'source' }],
    })

    expect(listed.length).toBeGreaterThan(1)
    expect(listed.every(name => jobOf(name) === 'video-to-video')).toBe(true)
  })
})

describe('with no model named', () => {
  it('uses the default for the job', async () => {
    expect((await ask({})).used).toEqual(['flux-2-klein-4b-turbo-edit'])
    expect((await ask({ modelQuery: 'an image edit model' })).used).toEqual([
      'flux-2-klein-4b-turbo-edit',
    ])
  })

  it('uses a model for reference pictures when that is what it gets', async () => {
    const { used, text } = await ask({
      taskType: 'image-to-video',
      inputs: [{ ref: 'A1', use: 'reference' }],
    })

    expect(jobOf(used[0])).toBe('reference-to-video')
    expect(text).toContain(used[0])
  })

  it('uses the cheapest model for a special job, and says so', async () => {
    const { used, text } = await ask({ specialJob: 'upscale' })

    expect(used).toEqual(['ai-image-upscaler'])
    expect(text).toContain("you didn't name a model")
  })

  it('takes the picture and the video of a special job both as sources', async () => {
    const { used, drafts } = await ask({
      taskType: 'image-to-video',
      specialJob: 'motion-control',
      inputs: [
        { ref: 'A1', use: 'source' },
        { ref: 'V1', use: 'reference' },
      ],
    })

    expect(jobOf(used[0])).toBe('motion-control')
    expect(drafts[0].inputs.map(input => input.use)).toEqual([
      'source',
      'source',
    ])
  })
})

describe('a video between two pictures', () => {
  it('asks for the second when there is one', async () => {
    const { used, text } = await ask({
      taskType: 'image-to-video',
      specialJob: 'start-end-frame',
    })
    expect(used).toEqual([])
    expect(text).toContain('i need two pictures')
  })

  it('lists models that take a last frame', async () => {
    const { listed } = await ask({
      taskType: 'image-to-video',
      modelQuery: 'seedance 2.5',
      inputs: [
        { ref: 'A1', use: 'source' },
        { ref: 'A2', use: 'source' },
      ],
    })
    expect(listed.sort()).toEqual([
      'seedance-2.5-first-last-frame',
      'seedance-2.5-flash-first-last-frame',
    ])
  })
})

describe('a chain', () => {
  it('names every model a step could mean', async () => {
    const step = {
      specialJob: null,
      options: PLAN.options,
      prompt: 'a knight',
    }
    const { text } = await ask({
      taskType: null,
      prompt: null,
      inputs: [],
      steps: [
        { ...step, taskType: 'text-to-image', modelQuery: null, inputs: [] },
        {
          ...step,
          taskType: 'image-to-image',
          modelQuery: 'nano banana',
          inputs: [{ ref: 'S1', use: 'source' }],
        },
      ],
    })

    expect(text).toContain("step 2 can't be done")
    expect(text.match(/nano-banana[a-z0-9-]*edit/g)).toHaveLength(7)
  })
})

describe('listings', () => {
  const list = (plan: Partial<Plan>) =>
    ask({ ...plan, intent: 'list_models', prompt: null, inputs: [] })

  it('lists every video editor by name, and says what is left out', async () => {
    const { listed, text } = await list({ taskType: 'video-to-video' })

    expect(listed.length).toBeGreaterThan(15)
    expect(listed.every(name => jobOf(name) === 'video-to-video')).toBe(true)
    expect(text).not.toContain('…and')
    expect(text).toMatch(/\d+ more are spicy, intl, vip or fixed-resolution/)
  })

  it('groups image models by the family people know them by', async () => {
    const { listed, text } = await list({ taskType: 'text-to-image' })

    expect(listed).toContain('nano banana')
    expect(listed).not.toContain('nano')
    expect(text).toContain('**nano banana**: 7 models')
    expect(text).not.toContain('…and')
  })

  it('lists a special job when asked about it', async () => {
    const { listed } = await list({ taskType: null, specialJob: 'upscale' })

    expect(listed).toHaveLength(14)
    expect(listed.every(name => jobOf(name) === 'upscale')).toBe(true)
  })
})
