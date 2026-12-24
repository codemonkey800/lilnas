import { HumanMessage } from '@langchain/core/messages'
import { Logger } from '@nestjs/common'

import { chainHarness } from 'src/generation/__tests__/helpers/chain-harness'
import { GenerationInput } from 'src/generation/generation.types'
import { Plan, PlanSchema, PlanStep } from 'src/llm/skills/generation/schemas'
import { GenerationSkill } from 'src/llm/skills/generation/skill'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'
import { PromptService } from 'src/messages/prompts/prompt.service'

jest.mock('nanoid', () => {
  let n = 0
  return { nanoid: () => `n${++n}` }
})

const OPTIONS: Plan['options'] = {
  aspectRatio: null,
  durationSeconds: null,
  resolution: null,
  count: null,
}

const step = (over: Partial<PlanStep> = {}): PlanStep => ({
  taskType: 'text-to-image',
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
      'img takes no images',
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
