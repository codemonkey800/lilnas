import { HumanMessage } from '@langchain/core/messages'
import { Logger } from '@nestjs/common'

import {
  chainHarness,
  draft,
  MODELS,
  restyle,
} from 'src/generation/__tests__/helpers/chain-harness'
import { GenerationInput } from 'src/generation/generation.types'
import {
  CANCELLED_TEXT,
  NOTHING_WAITING_TEXT,
} from 'src/llm/skills/generation/format'
import { Plan, PlanSchema, PlanStep } from 'src/llm/skills/generation/schemas'
import { GenerationSkill } from 'src/llm/skills/generation/skill'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'
import { PromptService } from 'src/messages/prompts/prompt.service'

jest.mock('nanoid', () => {
  let n = 0
  return { nanoid: () => `n${++n}` }
})

// The harness's models have made-up names, so they are labelled here.
jest.mock('src/generation/catalog/job-labels', () => {
  const actual = jest.requireActual<
    typeof import('src/generation/catalog/job-labels')
  >('src/generation/catalog/job-labels')
  const jobs: Record<string, ReturnType<typeof actual.jobOf>> = {
    img: 'text-to-image',
    anim: 'image-to-video',
    restyle: 'video-to-video',
    swap: 'video-to-video',
  }
  return {
    ...actual,
    jobOf: (model: Parameters<typeof actual.jobOf>[0]) =>
      jobs[model.name] ?? actual.jobOf(model),
  }
})

const OPTIONS: Plan['options'] = {
  aspectRatio: null,
  durationSeconds: null,
  resolution: null,
  count: null,
}

const step = (over: Partial<PlanStep> = {}): PlanStep => ({
  taskType: 'text-to-image',
  specialJob: null,
  modelQuery: null,
  prompt: 'a knight',
  options: OPTIONS,
  inputs: [],
  ...over,
})

const ANIMATE = step({
  taskType: 'image-to-video',
  prompt: 'it walks',
  inputs: [{ ref: 'S1', use: 'source' }],
})

const RESTYLE = step({
  taskType: 'video-to-video',
  prompt: 'as a cartoon',
  inputs: [{ ref: 'S2', use: 'source' }],
})

const plan = (steps: PlanStep[], over: Partial<Plan> = {}): Plan => ({
  intent: 'generate',
  taskType: null,
  specialJob: null,
  modelQuery: null,
  prompt: null,
  listQuery: null,
  options: OPTIONS,
  inputs: [],
  steps,
  ...over,
})

const fillOf = (prompt: string) => ({
  values: [{ name: 'prompt', value: prompt }],
})

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
})

function setup(planned: Plan, available: GenerationInput[] = []) {
  const h = chainHarness()
  const llm = new FakeLlmClient()
  llm.script('generation.plan', planned)
  // the fill step answers with the prompt it was given
  llm.script('generation.fill', call =>
    fillOf(String(call.messages.at(-1)?.content)),
  )
  const skill = new GenerationSkill(
    h.catalog,
    h.service,
    h.settingsService as never,
    { getStyleNote: () => null } as unknown as PromptService,
    { available: async () => available } as never,
    h.jobs as never,
    {} as never,
  )
  const run = async (text = 'make a knight, then animate it') => {
    const output = await skill.run(
      {
        message: new HumanMessage(text),
        history: [],
        userId: '111111111111111111',
        channelId: 'c1',
        guildId: 'g1',
        messageId: 'ask-1',
        discord: { userId: '111111111111111111', username: 'alice' },
      },
      { llm, logger: new Logger('test') },
    )
    return {
      ...output,
      text: String(output.messages[0]?.content ?? ''),
    }
  }
  const fills = () =>
    llm.calls.filter(call => call.operation === 'generation.fill')
  return { h, llm, run, fills }
}

describe('PlanSchema.steps', () => {
  it('accepts a two-step plan and requires the list', () => {
    const two = plan([step(), ANIMATE])
    expect(PlanSchema.parse(two)).toEqual(two)

    const without = Object.fromEntries(
      Object.entries(two).filter(([key]) => key !== 'steps'),
    )
    expect(PlanSchema.safeParse(without).success).toBe(false)
  })
})

describe('GenerationSkill, a chained request', () => {
  it('builds two steps end to end and names each with the total', async () => {
    const { h, run, fills } = setup(plan([step(), ANIMATE]))

    const output = await run()

    expect(fills()).toHaveLength(2)
    const [first, second] = h.jobs.all()
    expect(first).toMatchObject({ model: 'img', status: 'submitted' })
    expect(second).toMatchObject({
      model: 'anim',
      status: 'waiting',
      taskType: 'image-to-video',
      requestMessageId: 'ask-1',
      inputs: [{ ref: 'S1', source: 'step', jobId: first.id }],
    })
    expect(output.text).toContain('2 steps, about $0.21 in total')
    expect(output.text).toContain('1. **img** (text to image): about $0.01')
    expect(output.text).toContain('2. **anim** (image to video): about $0.2')
    expect(output.followUp).toBeNull()
  })

  it('tells the fill step about the earlier result it works on', async () => {
    const { run, fills } = setup(plan([step(), ANIMATE]))

    await run()

    expect(String(fills()[1].messages[0].content)).toContain(
      'source image: 1 (S1)',
    )
    expect(fills()[1].messages.at(-1)?.content).toBe('it walks')
  })

  it('builds a third step on the second', async () => {
    const { h, run } = setup(plan([step(), ANIMATE, RESTYLE]))

    const output = await run()

    const rows = h.jobs.all()
    expect(rows.map(row => row.model)).toEqual(['img', 'anim', 'restyle'])
    expect(rows[2].inputs[0]).toMatchObject({ ref: 'S2', kind: 'video' })
    expect(output.text).toContain('3 steps')
  })

  it('takes the step before when a later one names no input', async () => {
    const { h, run } = setup(plan([step(), { ...ANIMATE, inputs: [] }]))

    await run()

    expect(h.jobs.all()[1].inputs[0]).toMatchObject({ ref: 'S1' })
  })

  it('asks one yes for the whole price', async () => {
    const { h, run } = setup(plan([step(), ANIMATE]))
    h.settings.autoRunMaxUsd = 0.1

    const output = await run()

    expect(output.text).toContain('about $0.21 in total')
    expect(output.text).toContain('reply **yes** to run them all')
    expect(output.followUp).toEqual({
      data: { stage: 'confirm', jobId: h.jobs.all()[0].id },
    })
    expect(h.muapi.submit).not.toHaveBeenCalled()
  })

  it('refuses a fourth step before any fill or spend', async () => {
    const { h, run, fills } = setup(
      plan([step(), ANIMATE, RESTYLE, { ...RESTYLE, prompt: 'again' }]),
    )

    const output = await run()

    expect(output.text).toContain("at most 3 steps in one go and that's 4")
    expect(fills()).toHaveLength(0)
    expect(h.jobs.rows.size).toBe(0)
  })

  it.each([
    [
      'names no model we have',
      { ...ANIMATE, modelQuery: 'zzzqqq' },
      `i couldn't find a model called "zzzqqq"`,
    ],
    [
      'gives its model media it cannot take',
      { ...ANIMATE, modelQuery: 'img' },
      'img makes images, not videos. these can: anim.',
    ],
  ])('starts nothing when a step %s', async (_name, second, why) => {
    const { h, run } = setup(plan([step(), second]))

    const output = await run()

    expect(output.text).toContain(
      "i didn't start anything: step 2 can't be done.",
    )
    expect(output.text).toContain(why)
    expect(output.followUp).toBeNull()
    expect(h.jobs.rows.size).toBe(0)
    expect(h.muapi.submit).not.toHaveBeenCalled()
  })

  describe('when a step is given a video and an image it cannot take', () => {
    const CLIP: GenerationInput = {
      ref: 'A1',
      kind: 'video',
      source: 'attachment',
      use: 'source',
      url: 'https://cdn.discordapp.com/attachments/1/2/clip.mp4',
    }
    const SWAP = step({
      taskType: 'video-to-video',
      specialJob: null,
      modelQuery: 'restyle',
      prompt: 'replace the person with the robot',
      inputs: [
        { ref: 'A1', use: 'source' },
        { ref: 'S1', use: 'reference' },
      ],
    })
    const why =
      "i didn't start anything: step 2 can't be done. restyle takes a video but no reference images."

    function swapSetup() {
      const t = setup(plan([step(), SWAP]), [CLIP])
      const swap = {
        ...MODELS.restyle,
        name: 'swap',
        family: 'swap',
        inputFields: ['prompt', 'video_url', 'image_url'],
      }
      t.h.muapi.listModels.mockResolvedValue([...Object.values(MODELS), swap])
      return t
    }

    it('names the models that can', async () => {
      const { h, run } = swapSetup()

      const output = await run('make a robot, then put it in this video')

      expect(output.text).toBe(
        `${why} these can: swap. ask again with one of those.`,
      )
      expect(output.followUp).toBeNull()
      expect(h.jobs.rows.size).toBe(0)
    })

    it('keeps the plain reason when the alternatives cannot be listed', async () => {
      const { h, run } = swapSetup()
      const restyle = (await h.catalog.get('restyle'))!
      // its list entry looked fine; the schema says otherwise
      jest
        .spyOn(h.catalog, 'resolve')
        .mockResolvedValue({ kind: 'exact', model: restyle })
      jest.spyOn(h.catalog, 'alternatives').mockRejectedValue(new Error('down'))

      const output = await run('make a robot, then put it in this video')

      expect(output.text).toBe(why)
      expect(h.jobs.rows.size).toBe(0)
    })
  })

  it("starts nothing when a step's values stay invalid", async () => {
    const { h, llm, run, fills } = setup(plan([step(), ANIMATE]))
    // the second step never gets its prompt
    llm.script('generation.fill', call =>
      call.messages.at(-1)?.content === 'it walks'
        ? { values: [] }
        : fillOf('a knight'),
    )

    const output = await run()

    expect(fills()).toHaveLength(3)
    expect(output.text).toContain("step 2 can't be done")
    expect(output.text).toContain('valid settings for anim')
    expect(h.jobs.rows.size).toBe(0)
  })

  it('treats one listed step as an ordinary request', async () => {
    const { h, run } = setup(plan([step()]))

    const output = await run('make a knight')

    expect(h.jobs.all()).toEqual([
      expect.objectContaining({ chainId: null, model: 'img' }),
    ])
    expect(output.text).toContain('on it: img, about $0.01')
  })

  it('is unchanged for a plan with no steps', async () => {
    const { h, run } = setup(
      plan([], { taskType: 'text-to-image', prompt: 'a knight' }),
    )

    const output = await run('make a knight')

    expect(h.jobs.all()).toEqual([
      expect.objectContaining({ chainId: null, model: 'img' }),
    ])
    expect(output.text).toContain('on it: img, about $0.01')
  })
})

describe("GenerationSkill, 'cancel that' with nothing waiting for a yes", () => {
  /** The skill's two lookups, over the harness's rows. */
  function cancelSetup(planned: Plan) {
    const t = setup(planned)
    const newestFirst = () =>
      t.h.jobs.all().sort((a, b) => +b.createdAt - +a.createdAt)
    Object.assign(t.h.jobs, {
      latestAwaitingConfirmation: async () =>
        newestFirst().find(row => row.status === 'awaiting_confirmation') ??
        null,
      recentForUser: async (_user: string, _channel: string, limit: number) =>
        newestFirst().slice(0, limit),
    })
    const cancel = () => {
      t.llm.script('generation.plan', plan([], { intent: 'cancel' }))
      return t.run('cancel that')
    }
    return { ...t, cancel }
  }

  const PAGE: GenerationInput = {
    ref: 'L1',
    kind: 'page',
    source: 'page',
    use: 'source',
    url: 'https://video.example/watch/1',
  }

  const fromPage = draft({
    taskType: 'video-to-video',
    model: 'restyle',
    inputs: [PAGE],
  })

  it('cancels a job whose video is still being fetched', async () => {
    const { h, cancel } = cancelSetup(plan([]))
    await h.service.request(fromPage)
    expect(h.jobs.statuses()).toEqual(['preparing'])

    const output = await cancel()

    expect(h.jobs.statuses()).toEqual(['cancelled'])
    expect(output.text).toBe(CANCELLED_TEXT)
  })

  it('cancels a chain that is still fetching, with nothing charged', async () => {
    const { h, cancel } = cancelSetup(plan([]))
    await h.service.requestChain([fromPage, restyle(1)])

    const output = await cancel()

    expect(h.jobs.statuses()).toEqual(['cancelled', 'cancelled'])
    expect(output.text).toBe(CANCELLED_TEXT)
  })

  it('stops a running chain and does not say nothing was charged', async () => {
    const { h, run, cancel } = cancelSetup(plan([step(), ANIMATE, RESTYLE]))
    await run()
    expect(h.jobs.statuses()).toEqual(['submitted', 'waiting', 'waiting'])

    const output = await cancel()

    expect(h.jobs.statuses()).toEqual(['cancelled', 'cancelled', 'cancelled'])
    expect(output.text).toContain('may still be charged')
    expect(output.text).not.toContain('nothing was charged')

    h.finish('req-1', {})
    await h.tick()
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
  })

  it('counts a step whose submit is still on the wire as sent', async () => {
    const { h, run, cancel } = cancelSetup(plan([step(), ANIMATE]))
    let answer = () => {}
    h.muapi.submit.mockImplementationOnce(
      (endpoint, body) =>
        new Promise(resolve => {
          answer = () =>
            resolve({
              requestId: 'req-1',
              status: 'processing',
              endpoint,
              body,
            })
        }),
    )
    const asked = run()
    while (h.muapi.submit.mock.calls.length === 0) {
      await new Promise(resolve => setImmediate(resolve))
    }

    const output = await cancel()
    answer()
    await asked

    expect(output.text).toContain('may still be charged')
    expect(h.jobs.all()[1].status).toBe('cancelled')
  })

  it('says nothing is waiting when every job is past stopping', async () => {
    const { h, run, cancel } = cancelSetup(plan([step()]))
    await run('make a knight')

    const output = await cancel()

    expect(output.text).toBe(NOTHING_WAITING_TEXT)
    expect(h.jobs.statuses()).toEqual(['submitted'])
  })
})
