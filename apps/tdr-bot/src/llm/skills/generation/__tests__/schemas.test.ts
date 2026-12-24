import {
  isGenerationFollowUp,
  PlanSchema,
} from 'src/llm/skills/generation/schemas'

const FULL_NULL = {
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

describe('PlanSchema', () => {
  it('accepts a plan whose every nullable field is null', () => {
    expect(PlanSchema.parse(FULL_NULL)).toEqual(FULL_NULL)
  })

  it('accepts a full generate plan', () => {
    const plan = {
      intent: 'generate',
      taskType: 'image-to-video',
      specialJob: null,
      modelQuery: 'wan 2.7',
      prompt: 'make it move',
      listQuery: null,
      options: {
        aspectRatio: '16:9',
        durationSeconds: 5,
        resolution: '1080p',
        count: 2,
      },
      inputs: [
        { ref: 'A1', use: 'source' },
        { ref: 'L1', use: 'reference' },
      ],
      steps: [],
    }

    expect(PlanSchema.parse(plan)).toEqual(plan)
  })

  it.each([
    'generate',
    'list_models',
    'confirm',
    'cancel',
    'status',
    'balance',
    'other',
  ])('accepts the intent %s', intent => {
    expect(PlanSchema.safeParse({ ...FULL_NULL, intent }).success).toBe(true)
  })

  it.each([
    'taskType',
    'modelQuery',
    'prompt',
    'listQuery',
    'options',
    'inputs',
    'steps',
  ])('requires %s', key => {
    const rest = Object.fromEntries(
      Object.entries(FULL_NULL).filter(([k]) => k !== key),
    )

    expect(PlanSchema.safeParse(rest).success).toBe(false)
  })

  it.each(['aspectRatio', 'durationSeconds', 'resolution', 'count'])(
    'requires options.%s',
    key => {
      const options = Object.fromEntries(
        Object.entries(FULL_NULL.options).filter(([k]) => k !== key),
      )

      expect(PlanSchema.safeParse({ ...FULL_NULL, options }).success).toBe(
        false,
      )
    },
  )

  it('rejects an unknown intent and an unknown task type', () => {
    expect(PlanSchema.safeParse({ ...FULL_NULL, intent: 'draw' }).success).toBe(
      false,
    )
    expect(
      PlanSchema.safeParse({ ...FULL_NULL, taskType: 'text-to-audio' }).success,
    ).toBe(false)
  })

  it('rejects a duration that is not a number', () => {
    expect(
      PlanSchema.safeParse({
        ...FULL_NULL,
        options: { ...FULL_NULL.options, durationSeconds: '5' },
      }).success,
    ).toBe(false)
  })
})

describe('isGenerationFollowUp', () => {
  const pending = {
    taskType: 'text-to-video',
    prompt: 'waves',
    options: FULL_NULL.options,
  }

  it('accepts a pick_model follow-up saved before requestMessageId existed', () => {
    expect(
      isGenerationFollowUp({ stage: 'pick_model', candidates: ['a'], pending }),
    ).toBe(true)
  })

  it('accepts a pick_model follow-up that carries requestMessageId', () => {
    expect(
      isGenerationFollowUp({
        stage: 'pick_model',
        candidates: ['a'],
        pending: { ...pending, requestMessageId: 'req1' },
      }),
    ).toBe(true)
  })
})
