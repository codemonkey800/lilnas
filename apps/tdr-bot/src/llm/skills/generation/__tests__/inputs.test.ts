import { BaseMessage, HumanMessage } from '@langchain/core/messages'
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
  DetailFixtureName,
  modelDetailResponses,
  modelsResponse,
} from 'src/generation/muapi/__tests__/fixtures'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import {
  MuapiModel,
  muapiModelDetailSchema,
  muapiModelListSchema,
} from 'src/generation/muapi/muapi.schemas'
import {
  GenerationDraft,
  GenerationService,
  RequestResult,
} from 'src/generation/service/generation.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'
import { Plan } from 'src/llm/skills/generation/schemas'
import { GenerationSkill } from 'src/llm/skills/generation/skill'
import { SkillInput } from 'src/llm/skills/skill.interface'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'
import type { MessageMedia } from 'src/messages/message-media'
import { PromptService } from 'src/messages/prompts/prompt.service'

const recorded = muapiModelListSchema.parse(modelsResponse)

const PLAN: Plan = {
  intent: 'generate',
  taskType: 'image-to-image',
  specialJob: null,
  modelQuery: null,
  prompt: 'make it darker',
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

const DEFAULT_MODELS = {
  'text-to-image': 'flux-schnell',
  'image-to-image': 'flux-2-klein-4b-turbo-edit',
  'text-to-video': 'wan2.2-5b-fast-t2v',
  'image-to-video': 'seedance-pro-i2v-fast',
  'video-to-video': 'wan2.7-video-edit',
}

const media = (
  name: string,
  id: string,
  origin: MessageMedia['origin'] = 'attachment',
): MessageMedia => {
  const video = name.endsWith('.mp4')
  return {
    origin,
    kind: video ? 'video' : 'image',
    url: `https://cdn.discordapp.com/attachments/1/${id}/${name}`,
    name,
    contentType: video ? 'video/mp4' : 'image/png',
    sizeBytes: 10,
    channelId: 'c',
    messageId: 'm',
    attachmentId: id,
  }
}

const CLIP = media('clip.mp4', 'v')
const CAT = media('cat.png', 'i')
const DOG = media('dog.png', 'd')

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000 - 5_000)

const finished = (extra: Partial<GenerationJob> = {}): GenerationJob =>
  ({
    id: 'gen_1',
    model: 'z-image-turbo',
    status: 'completed',
    promptSummary: 'a fox in snow',
    createdAt: minutesAgo(4),
    completedAt: minutesAgo(3),
    estimatedCostUsd: 0.007,
    outputs: [
      {
        kind: 'image',
        publicUrl: 'https://storage.lilnas.io/generations/gen_1/0.png',
        contentType: 'image/png',
        sizeBytes: 10,
      },
    ],
    ...extra,
  }) as GenerationJob

const submitted = (model: string): RequestResult => ({
  kind: 'submitted',
  job: { id: 'gen_2', model, estimatedCostUsd: 0.1 } as GenerationJob,
})

const setup = (
  options: {
    models?: MuapiModel[]
    recent?: GenerationJob[]
    delivered?: GenerationJob
    defaultModels?: Record<string, string>
  } = {},
) => {
  const client = {
    listModels: jest.fn(async () => options.models ?? recorded),
    getModel: jest.fn(async (name: string) =>
      muapiModelDetailSchema.parse(
        modelDetailResponses[name as DetailFixtureName] ??
          modelsResponse.models.find(model => model.name === name),
      ),
    ),
  }
  const jobs = {
    recentCompleted: jest.fn(async () => options.recent ?? []),
    findByDeliveryMessageId: jest.fn(async () => options.delivered ?? null),
    findById: jest.fn(async (id: string) =>
      [...(options.recent ?? []), options.delivered].find(
        found => found?.id === id,
      ),
    ),
  } as unknown as GenerationJobsRepository
  const service = {
    precheck: jest.fn(async () => null),
    request: jest.fn<Promise<RequestResult>, [GenerationDraft]>(async draft =>
      submitted(draft.model),
    ),
  }
  const llm = new FakeLlmClient()
  const skill = new GenerationSkill(
    new MuapiCatalogService(client as unknown as MuapiClient),
    service as unknown as GenerationService,
    {
      get: async () => ({
        defaultModels: options.defaultModels ?? DEFAULT_MODELS,
      }),
    } as unknown as GenerationSettingsService,
    { getStyleNote: () => null } as unknown as PromptService,
    new GenerationInputResolver(jobs),
    jobs,
    client as unknown as MuapiClient,
  )
  llm.script('generation.fill', {
    values: [{ name: 'prompt', value: 'darker' }],
  })

  const run = (text: string, extra: Partial<SkillInput> = {}) =>
    skill.run(
      {
        message: new HumanMessage(text),
        history: [],
        userId: 'u',
        channelId: 'c',
        guildId: 'g',
        discord: { userId: 'u', username: 'someone' },
        messageId: 'req1',
        ...extra,
      },
      { llm, logger: new Logger('test') },
    )

  const messagesOf = (operation: string) =>
    llm.calls.find(call => call.operation === operation)!.messages

  return {
    llm,
    service,
    run,
    plan: (plan: Partial<Plan>) =>
      llm.script('generation.plan', { ...PLAN, ...plan }),
    draft: () => service.request.mock.calls.at(-1)![0],
    /** The draft's inputs as "ref:use". */
    chosen: () =>
      service.request.mock.calls
        .at(-1)![0]
        .inputs.map(input => `${input.ref}:${input.use}`),
    planSystem: () => String(messagesOf('generation.plan')[0].content),
    fillSystem: () => String(messagesOf('generation.fill')[0].content),
    fillMessages: () =>
      messagesOf('generation.fill').map(m => String(m.content)),
    filled: () => llm.calls.some(call => call.operation === 'generation.fill'),
  }
}

const textOf = (output: { messages: BaseMessage[] }) =>
  String(output.messages[0].content)

const source = (ref: string) => ({ ref, use: 'source' as const })
const reference = (ref: string) => ({ ref, use: 'reference' as const })

describe('the input list in the plan prompt', () => {
  it('has one line per input, built in code, with no URL', async () => {
    const t = setup({ recent: [finished()] })
    t.plan({ intent: 'other' })

    await t.run(
      'like https://example.com/pics/dog.jpg?sig=1 and https://youtu.be/abc',
      { media: [CAT, media('old.mp4', 'o', 'reply')] },
    )

    const system = t.planSystem()
    expect(system).toContain(
      [
        'A1 image cat.png (attached)',
        'R1 video old.mp4 (on the message being replied to)',
        'L1 image link example.com/…/dog.jpg',
        'L2 video page link youtu.be/…',
        "P1 image made 3 minutes ago with z-image-turbo: 'a fox in snow'",
      ].join('\n'),
    )
    expect(system).not.toMatch(/https?:\/\//)
    expect(system).toContain('"source": the thing being edited or animated')
    expect(system).toContain('"reference": a picture to borrow')
    expect(system).toMatch(/"this", "it" and "that one"/)
  })

  it('says there are none', async () => {
    const t = setup()
    t.plan({ intent: 'other' })

    await t.run('hello')

    expect(t.planSystem()).toContain('Available inputs: none.')
  })

  it('takes no URL from an earlier prompt', async () => {
    const t = setup({
      recent: [finished({ promptSummary: 'copy https://evil.example/x.png' })],
    })
    t.plan({ intent: 'other' })

    await t.run('hm')

    expect(t.planSystem()).not.toContain('evil')
  })
})

describe('choosing inputs', () => {
  it('drops refs that are not in the list, and repeats', async () => {
    const t = setup()
    t.plan({ inputs: [source('A7'), source('A1'), reference('A1')] })

    await t.run('make it darker', { media: [CAT] })

    expect(t.chosen()).toEqual(['A1:source'])
  })

  it('makes "make it darker" with nothing attached work on P1', async () => {
    const t = setup({ recent: [finished()] })
    t.plan({ inputs: [source('P1')] })

    await t.run('make it darker')

    expect(t.draft()).toMatchObject({
      taskType: 'image-to-image',
      model: 'flux-2-klein-4b-turbo-edit',
      requestMessageId: 'req1',
      inputs: [{ ref: 'P1', use: 'source', jobId: 'gen_1' }],
    })
  })

  it('takes R1 from a reply to a result', async () => {
    const delivered = finished({ id: 'gen_9' })
    const t = setup({ delivered, recent: [delivered] })
    // R1 and P1 are the same file here: it is sent once.
    t.plan({ inputs: [source('R1'), reference('P1')] })

    await t.run('make it darker', {
      replyTo: { messageId: 'd', content: 'here you go', fromBot: true },
    })

    expect(t.planSystem()).toContain(
      "R1 image on the message being replied to, made 3 minutes ago with z-image-turbo: 'a fox in snow'",
    )
    expect(t.chosen()).toEqual(['R1:source'])
    expect(t.draft().inputs[0].jobId).toBe('gen_9')
  })
})

describe('the task type, settled from the inputs', () => {
  it.each([
    [
      'a source video',
      [CLIP],
      [source('A1')],
      'text-to-image',
      'video-to-video',
    ],
    [
      'a source image, video asked for',
      [CAT],
      [source('A1')],
      'text-to-video',
      'image-to-video',
    ],
    [
      'a source image, video-to-video planned',
      [CAT],
      [source('A1')],
      'video-to-video',
      'image-to-video',
    ],
    [
      'a source image',
      [CAT],
      [source('A1')],
      'text-to-image',
      'image-to-image',
    ],
    [
      'a reference image, image asked for',
      [CAT],
      [reference('A1')],
      'text-to-image',
      'image-to-image',
    ],
    [
      'a reference image, video asked for',
      [CAT],
      [reference('A1')],
      'text-to-video',
      'image-to-video',
    ],
    [
      'a video alone, marked as reference',
      [CLIP],
      [reference('A1')],
      'video-to-video',
      'video-to-video',
    ],
    ['nothing, an image', [CAT], [], 'text-to-image', 'text-to-image'],
    ['nothing, a video', [], [], 'text-to-video', 'text-to-video'],
  ] as const)('%s', async (_name, attached, inputs, asked, expected) => {
    const t = setup()
    t.plan({ taskType: asked, inputs: [...inputs] })

    await t.run('do it', { media: [...attached] })

    expect(t.draft().taskType).toBe(expected)
    expect(t.draft().model).toBe(DEFAULT_MODELS[expected])
    expect(t.draft().inputs).toHaveLength(inputs.length)
  })
})

describe('a plan that needs media and has none', () => {
  const asks = (kind: 'image' | 'video') =>
    `i don't have the ${kind} to work from, so i didn't make anything. attach it, link it or reply to the message that has it, and ask again.`

  const nothingSpent = (t: ReturnType<typeof setup>) => {
    expect(t.filled()).toBe(false)
    expect(t.service.request).not.toHaveBeenCalled()
  }

  it.each([
    ['image-to-image', 'image'],
    ['image-to-video', 'image'],
    ['video-to-video', 'video'],
  ] as const)('%s asks for the %s and spends nothing', async (asked, kind) => {
    const t = setup()
    t.plan({ taskType: asked })

    const result = await t.run('make this photo darker')

    expect(textOf(result)).toBe(asks(kind))
    expect(result.followUp).toBeNull()
    nothingSpent(t)
  })

  it('asks when the only refs chosen are not in the list', async () => {
    const t = setup()
    t.plan({ inputs: [source('P1')] })

    const result = await t.run('make this photo darker')

    expect(textOf(result)).toBe(asks('image'))
    nothingSpent(t)
  })

  it('asks before a chain whose first step has nothing to work on', async () => {
    const t = setup()
    const step = {
      specialJob: null,
      modelQuery: null,
      options: PLAN.options,
      inputs: [],
    }
    t.plan({
      taskType: null,
      steps: [
        { ...step, taskType: 'image-to-image', prompt: 'make it darker' },
        { ...step, taskType: 'image-to-video', prompt: 'it walks' },
      ],
    })

    const result = await t.run('make this photo darker, then animate it')

    expect(textOf(result)).toBe(asks('image'))
    nothingSpent(t)
  })

  it.each([
    ['says it in its own voice', 'attach it, link it or reply to it!', true],
    ['uses the fixed text when the ways to send it are lost', 'no pic?', false],
  ])('%s', async (_name, voiced, kept) => {
    const t = setup()
    t.plan({})
    t.llm.script('generation.missingMedia', voiced)

    const result = await t.run('make this photo darker')

    expect(textOf(result)).toBe(kept ? voiced : asks('image'))
  })
})

describe('the capability check', () => {
  const ask = () => {
    const t = setup()
    t.plan({
      taskType: 'video-to-video',
      specialJob: null,
      modelQuery: 'happywan-prime-video-edit',
      prompt: 'swap in this cat',
      inputs: [reference('A2'), source('A1')],
    })
    return t
  }

  it('says what does not fit, offers models that can, and makes no fill call', async () => {
    const t = ask()

    const result = await t.run('swap in this cat', { media: [CLIP, CAT] })

    expect(textOf(result)).toBe(
      [
        'happywan-prime-video-edit takes a video but no reference images.',
        'these could do it, reply with a number:',
        '1. **wan2.7-video-edit**: from $0.10',
        '2. **happy-horse-1.1-video-edit**: from $0.70',
      ].join('\n'),
    )
    expect(t.filled()).toBe(false)
    expect(t.service.request).not.toHaveBeenCalled()
    expect(result.followUp).toMatchObject({
      data: {
        stage: 'pick_model',
        candidates: ['wan2.7-video-edit', 'happy-horse-1.1-video-edit'],
        pending: {
          requestMessageId: 'req1',
          inputs: [
            { ref: 'A1', use: 'source' },
            { ref: 'A2', use: 'reference' },
          ],
        },
      },
    })
  })

  it('continues with the same inputs when one is picked', async () => {
    const t = ask()
    const asked = await t.run('swap in this cat', { media: [CLIP, CAT] })

    await t.run('2', {
      messageId: 'pick1',
      followUp: (asked.followUp as { data: unknown }).data,
    })

    expect(t.draft()).toMatchObject({
      model: 'happy-horse-1.1-video-edit',
      taskType: 'video-to-video',
      requestMessageId: 'req1',
      inputs: [
        { ref: 'A1', use: 'source', url: CLIP.url },
        { ref: 'A2', use: 'reference', url: CAT.url },
      ],
    })
  })

  it('keeps the exact reason when the voiced lead-in leaves it out', async () => {
    const t = ask()
    t.llm.script('generation.incapable', { intro: 'nope.', outro: 'pick one' })

    const result = await t.run('swap in this cat', { media: [CLIP, CAT] })

    expect(textOf(result)).toMatch(
      /^nope\.\nhappywan-prime-video-edit takes a video but no reference images\.\n\n1\. /,
    )
  })

  it('refuses a model that needs media the request has none of', async () => {
    const t = setup()
    t.plan({ taskType: 'text-to-video', modelQuery: 'wan2.7-video-edit' })

    const result = await t.run('make waves with wan2.7-video-edit')

    expect(textOf(result)).toContain('wan2.7-video-edit needs a source video.')
    expect(t.filled()).toBe(false)
    expect(t.service.request).not.toHaveBeenCalled()
  })

  it('replaces a default that cannot take the inputs and says which', async () => {
    const t = setup({
      defaultModels: {
        ...DEFAULT_MODELS,
        'video-to-video': 'happywan-prime-video-edit',
      },
    })
    t.plan({ inputs: [source('A1'), reference('A2')] })

    const result = await t.run('swap in this cat', { media: [CLIP, CAT] })

    expect(t.draft().model).toBe('wan2.7-video-edit')
    expect(textOf(result)).toContain(
      "the default model happywan-prime-video-edit takes a video but no reference images, so i'm using the cheapest one that can, wan2.7-video-edit.",
    )
  })

  it('says so when no model of the kind can take them', async () => {
    const t = setup()
    t.plan({ inputs: [source('A1'), reference('A2')] })

    const result = await t.run('like that one', {
      media: [CLIP, media('style.mp4', 's')],
    })

    expect(textOf(result)).toBe(
      'none of the video to video models can take that: wan2.7-video-edit takes no reference videos.',
    )
    expect(t.service.request).not.toHaveBeenCalled()
  })

  it('handles an incapable answer from the service the same way', async () => {
    const t = setup()
    t.plan({ inputs: [source('A1')] })
    const alternatives = recorded
      .filter(model =>
        [
          'qwen-image-edit',
          'qwen-image-edit-2511',
          'bytedance-seededit-v3',
          'bytedance-seedream-v4-edit',
        ].includes(model.name),
      )
      .map(model => toCatalogModel(model)!)
    t.service.request.mockResolvedValue({
      kind: 'incapable',
      reasons: ['flux-2-klein-4b-turbo-edit takes no source image'],
      alternatives,
    })

    const result = await t.run('make it darker', { media: [CAT] })

    const text = textOf(result)
    expect(text).toContain(
      'flux-2-klein-4b-turbo-edit takes no source image.\n',
    )
    // every one the service offers, not the first few
    expect(text).toContain('\n4. **')
    expect(result.followUp).toMatchObject({
      data: {
        candidates: alternatives.map(model => model.name),
        pending: { inputs: [{ ref: 'A1', use: 'source' }] },
      },
    })
  })
})

describe('the fill step with inputs', () => {
  it('names the media in order, with no URL in or out of the LLM', async () => {
    const t = setup()
    t.plan({
      prompt: 'swap the dog https://example.com/pics/dog.png into Video1',
      modelQuery: 'happy-horse-1.1-video-edit',
      inputs: [reference('L1'), reference('A2'), source('A1')],
    })
    t.llm.script('generation.fill', {
      values: [
        { name: 'prompt', value: 'use @image1 https://evil.example/x.png' },
        { name: 'video_url', value: 'https://evil.example/v.mp4' },
      ],
    })

    await t.run('swap the dog https://example.com/pics/dog.png into Video1', {
      media: [CLIP, CAT],
    })

    expect(t.fillSystem()).toContain(
      'source video: 1 (A1 clip.mp4); reference images: 2 (@image1 is L1, @image2 is A2 cat.png)',
    )
    for (const content of t.fillMessages()) {
      expect(content).not.toMatch(/https?:\/\//)
    }
    expect(t.draft().values).toEqual({ prompt: 'use @image1' })
    expect(t.chosen()).toEqual(['A1:source', 'L1:reference', 'A2:reference'])
  })

  it('counts the source in the list when the model has only a list', async () => {
    const t = setup()
    t.plan({ inputs: [reference('A2'), source('A1')] })

    await t.run('put the dog in', { media: [CAT, DOG] })

    expect(t.fillSystem()).toContain(
      'source image: 1 (@image1 is A1 cat.png); reference images: 1 (@image2 is A2 dog.png)',
    )
  })

  it('edits with nano banana 3 cheap: the photo is image 1, not a mask', async () => {
    const cheap = muapiModelDetailSchema.parse(
      modelDetailResponses['nano-banana-3-edit-cheap'],
    )
    const t = setup({
      models: [...recorded, cheap],
      defaultModels: { ...DEFAULT_MODELS, 'image-to-image': cheap.name },
    })
    t.plan({ inputs: [source('A1')] })

    await t.run('make it darker', { media: [CAT] })

    expect(t.draft().model).toBe('nano-banana-3-edit-cheap')
    expect(t.fillSystem()).toContain('source image: 1 (@image1 is A1 cat.png)')
    expect(t.fillSystem()).not.toContain('- mask_url')
  })

  it('gives a picture with a field of its own no number', async () => {
    const t = setup()
    t.plan({ modelQuery: 'qwen-image-edit', inputs: [source('A1')] })

    await t.run('make it darker', { media: [CAT] })

    expect(t.fillSystem()).toContain('source image: 1 (A1 cat.png)')
  })

  it('says nothing about media for text alone', async () => {
    const t = setup()
    t.plan({ taskType: 'text-to-image', prompt: 'a fox' })

    await t.run('make a fox')

    expect(t.fillSystem()).not.toContain('also carries this media')
    expect(t.draft().inputs).toEqual([])
  })
})

describe('a video page link', () => {
  const link = 'https://youtu.be/abc'
  const ask = () => {
    const t = setup()
    t.plan({
      taskType: 'video-to-video',
      prompt: 'make it anime',
      inputs: [source('L1')],
    })
    return t
  }

  it('is passed through as it is, and says the video is being fetched', async () => {
    const t = ask()
    t.service.request.mockResolvedValue({
      kind: 'preparing',
      job: { model: 'wan2.7-video-edit' } as GenerationJob,
    })

    const result = await t.run(`make ${link} anime`)

    expect(t.draft()).toMatchObject({
      taskType: 'video-to-video',
      inputs: [{ ref: 'L1', kind: 'page', url: link, use: 'source' }],
      requestMessageId: 'req1',
    })
    expect(textOf(result)).toBe(
      "fetching the video from that link first, i'll come back with the price.",
    )
  })

  it("replies with the service's refusal while pages are not supported", async () => {
    const t = ask()
    t.service.request.mockResolvedValue({
      kind: 'refused',
      reason: 'unsupported',
      message: "links to video pages aren't supported yet",
    })

    const result = await t.run(`make ${link} anime`)

    expect(textOf(result)).toBe("links to video pages aren't supported yet")
  })
})
