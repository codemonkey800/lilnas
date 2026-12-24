import { Logger } from '@nestjs/common'

import {
  animate,
  ChainHarness,
  chainHarness,
  draft,
  NOW,
  restyle,
  stepInput,
  STORAGE,
  SWAP_MODEL,
  USER,
} from 'src/generation/__tests__/helpers/chain-harness'
import { GenerationInput, JobOutput } from 'src/generation/generation.types'
import { MuapiError } from 'src/generation/muapi/muapi.errors'

jest.mock('nanoid', () => {
  let n = 0
  return { nanoid: () => `n${++n}` }
})

const threeSteps = () => [draft(), animate(1), restyle(2)]

const output = (path: string): JobOutput => ({
  sourceUrl: `https://cdn.muapi.ai/outputs/${path}`,
  bucket: 'generations',
  key: path,
  publicUrl: `${STORAGE}/generations/${path}`,
  contentType: 'image/png',
  sizeBytes: 5,
  kind: 'image',
})

/** Marks the first step done, as delivery leaves it when it hands on. */
async function finishFirstStep(h: ChainHarness) {
  const [first] = h.jobs.all()
  return (await h.jobs.update(first.id, {
    status: 'delivering',
    outputs: [output('knight/a.png')],
  }))!
}

const PAGE: GenerationInput = {
  ref: 'L1',
  kind: 'page',
  source: 'page',
  use: 'source',
  url: 'https://www.instagram.com/reel/abc/',
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
})

describe('GenerationService.requestChain', () => {
  it('stores every step under one chain and submits only the first', async () => {
    const h = chainHarness()

    const result = await h.service.requestChain([draft(), animate()])

    const [first, second] = h.jobs.all()
    expect(result).toMatchObject({ kind: 'submitted', job: { id: first.id } })
    expect(first).toMatchObject({
      status: 'submitted',
      stepIndex: 0,
      muapiRequestId: 'req-1',
      estimatedCostUsd: 0.01,
      requestMessageId: 'ask-1',
    })
    expect(second).toMatchObject({
      status: 'waiting',
      stepIndex: 1,
      muapiRequestId: null,
      estimatedCostUsd: 0.2,
      requestMessageId: 'ask-1',
      chainId: first.chainId,
    })
    expect(first.chainId).toMatch(/^chain_/)
    expect(second.inputs).toEqual([
      { ...stepInput(1), jobId: first.id, outputIndex: 0 },
    ])
    // the stand-in link used to check and price it is never stored or sent
    expect(second.body).toEqual({ prompt: 'it walks', duration: 5 })
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
    expect(h.muapi.submit).toHaveBeenCalledWith('/api/v1/img', {
      prompt: 'a knight',
    })
  })

  it('runs a third step, each taking the one before', async () => {
    const h = chainHarness()

    await h.service.requestChain(threeSteps())

    const rows = h.jobs.all()
    expect(rows.map(row => row.status)).toEqual([
      'submitted',
      'waiting',
      'waiting',
    ])
    expect(rows[2].inputs[0].jobId).toBe(rows[1].id)
  })

  it('refuses a fourth step before anything is priced', async () => {
    const h = chainHarness()

    const result = await h.service.requestChain([...threeSteps(), restyle(3)])

    expect(result).toMatchObject({ kind: 'refused', reason: 'too_many_steps' })
    expect(h.muapi.estimateCost).not.toHaveBeenCalled()
    expect(h.jobs.rows.size).toBe(0)
  })

  it('asks once, on the sum, when each step alone would just run', async () => {
    const h = chainHarness()
    h.settings.autoRunMaxUsd = 0.21
    const decide = jest.spyOn(h.guard, 'decide')

    const result = await h.service.requestChain([draft(), animate()])

    expect(decide).toHaveBeenCalledTimes(1)
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ costUsd: 0.21, confirmed: false }),
    )
    expect(result).toMatchObject({ kind: 'needs_confirmation', costUsd: 0.21 })
    expect(h.jobs.statuses()).toEqual([
      'awaiting_confirmation',
      'awaiting_confirmation',
    ])
    expect(h.muapi.submit).not.toHaveBeenCalled()
  })

  it('counts the sum against the daily cap', async () => {
    const h = chainHarness()
    h.settings.dailyCapUsd = 0.2

    const result = await h.service.requestChain([draft(), animate()])

    expect(result).toMatchObject({ kind: 'refused', reason: 'daily_cap' })
    expect(h.jobs.rows.size).toBe(0)
    expect(h.muapi.submit).not.toHaveBeenCalled()
  })

  it('holds the whole sum in the spend as soon as the chain starts', async () => {
    const h = chainHarness()

    await h.service.requestChain([draft(), animate()])

    await expect(h.jobs.spentSince()).resolves.toBeCloseTo(0.21)
  })

  it.each([
    ['values the model turns down', 'invalid', { values: {} }],
    ['media the model cannot take', 'incapable', { model: 'img' }],
  ])('stops everything over %s', async (_name, kind, over) => {
    const h = chainHarness()

    const result = await h.service.requestChain([
      draft(),
      { ...animate(), ...over },
    ])

    expect(result).toMatchObject({ kind, step: 1 })
    expect(h.muapi.estimateCost).not.toHaveBeenCalled()
    expect(h.muapi.submit).not.toHaveBeenCalled()
    expect(h.jobs.rows.size).toBe(0)
  })

  it('stops everything when a step names a result that is not before it', async () => {
    const h = chainHarness()

    const result = await h.service.requestChain([draft(), animate(2)])

    expect(result).toMatchObject({ kind: 'error', step: 1 })
    expect(h.jobs.rows.size).toBe(0)
  })

  it('prices a step on an earlier video by the length asked of it', async () => {
    const h = chainHarness()
    const eight = animate()
    eight.values = { prompt: 'it walks', duration: 8 }

    await h.service.requestChain([draft(), eight, restyle(2)])

    expect(h.muapi.estimateCost).toHaveBeenCalledWith(
      'restyle',
      expect.objectContaining({ duration: 8 }),
    )
    expect(h.jobs.all()[2].estimatedCostUsd).toBe(0.08)
  })

  it('uses the unknown-length rule when the earlier step sets no length', async () => {
    const h = chainHarness()
    h.settings.autoRunMaxUsd = 100

    const result = await h.service.requestChain([
      draft(),
      animate(),
      restyle(2),
      // the third step's own video has no set length
    ])
    expect(result.kind).toBe('submitted')

    const other = chainHarness()
    other.settings.autoRunMaxUsd = 100
    const unknown = await other.service.requestChain([
      draft({
        taskType: 'video-to-video',
        model: 'restyle',
        inputs: [
          {
            ref: 'A1',
            kind: 'video',
            source: 'attachment',
            use: 'source',
            url: 'https://cdn.discordapp.com/a.mp4',
            durationSec: 3,
          },
        ],
      }),
      restyle(1),
    ])

    expect(unknown).toMatchObject({
      kind: 'needs_confirmation',
      note: expect.stringContaining(
        "step 2 is billed by how long step 1's video is",
      ),
    })
    expect(other.jobs.all()[1].estimatedCostUsd).toBe(0.6)
  })

  it('treats a single step as an ordinary request', async () => {
    const h = chainHarness()

    await h.service.requestChain([draft()])

    expect(h.jobs.all()).toEqual([
      expect.objectContaining({ chainId: null, status: 'submitted' }),
    ])
  })

  it('drops the later steps when the first one cannot be submitted', async () => {
    const h = chainHarness()
    h.muapi.submit.mockRejectedValueOnce(
      new MuapiError('no credit', { status: 402 }),
    )

    const result = await h.service.requestChain([draft(), animate()])

    expect(result).toMatchObject({
      kind: 'error',
      step: 0,
      laterStepsDropped: true,
      message: expect.stringContaining(
        'the later steps were not run or charged.',
      ),
    })
    expect(h.jobs.statuses()).toEqual(['failed', 'cancelled'])
  })
})

describe('confirming and cancelling a chain', () => {
  const asked = async () => {
    const h = chainHarness()
    h.settings.autoRunMaxUsd = 0
    await h.service.requestChain(threeSteps())
    return h
  }

  it.each([0, 1, 2])('confirms the whole chain from step %i', async index => {
    const h = await asked()
    const row = h.jobs.all()[index]

    const result = await h.service.confirm(row.id, USER)

    expect(result.kind).toBe('submitted')
    expect(h.jobs.statuses()).toEqual(['submitted', 'waiting', 'waiting'])
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
  })

  it('takes only one of two yeses', async () => {
    const h = await asked()
    const [first, second] = h.jobs.all()

    const results = await Promise.all([
      h.service.confirm(first.id, USER),
      h.service.confirm(second.id, USER),
    ])

    expect(results.map(r => r.kind).sort()).toEqual(['refused', 'submitted'])
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
  })

  it('checks the sum against the cap again at the yes', async () => {
    const h = await asked()
    h.settings.dailyCapUsd = 0.2

    const result = await h.service.confirm(h.jobs.all()[0].id, USER)

    expect(result).toMatchObject({ kind: 'refused', reason: 'daily_cap' })
    expect(h.muapi.submit).not.toHaveBeenCalled()
  })

  it.each([0, 2])('cancels every step from step %i', async index => {
    const h = await asked()
    const row = h.jobs.all()[index]

    await expect(h.service.cancel(row.id, USER)).resolves.toMatchObject({
      id: row.id,
    })
    expect(h.jobs.statuses()).toEqual(['cancelled', 'cancelled', 'cancelled'])
  })

  it('cancels what has not finished from a finished step', async () => {
    const h = chainHarness()
    await h.service.requestChain(threeSteps())
    const first = await finishFirstStep(h)

    await h.service.cancel(first.id, USER)

    expect(h.jobs.statuses()).toEqual(['delivering', 'cancelled', 'cancelled'])
  })
})

describe('GenerationService.startNextStep', () => {
  const started = async () => {
    const h = chainHarness()
    await h.service.requestChain([draft(), animate()])
    return h
  }

  it('submits the next step with the finished file on our storage', async () => {
    const h = await started()

    const next = await h.service.startNextStep(await finishFirstStep(h))

    expect(next.kind).toBe('started')
    expect(h.muapi.submit).toHaveBeenLastCalledWith('/api/v1/anim', {
      prompt: 'it walks',
      duration: 5,
      image_url: `${STORAGE}/generations/knight/a.png`,
    })
    expect(h.jobs.all()[1]).toMatchObject({
      status: 'submitted',
      muapiRequestId: 'req-2',
    })
  })

  it('submits it once however often it is asked', async () => {
    const h = await started()
    const done = await finishFirstStep(h)

    await h.service.startNextStep(done)

    await expect(h.service.startNextStep(done)).resolves.toEqual({
      kind: 'none',
    })
    expect(h.muapi.submit).toHaveBeenCalledTimes(2)
  })

  it('does nothing for a job of its own', async () => {
    const h = chainHarness()
    await h.service.request(draft())

    await expect(h.service.startNextStep(h.jobs.all()[0])).resolves.toEqual({
      kind: 'none',
    })
  })

  it('does not start a step once generation is switched off', async () => {
    const h = await started()
    const done = await finishFirstStep(h)
    h.settings.enabled = false

    const next = await h.service.startNextStep(done)

    expect(next).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('switched off'),
    })
    expect(h.jobs.statuses()[1]).toBe('failed')
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
  })

  it('fails the step when the earlier file is missing', async () => {
    const h = await started()

    const next = await h.service.startNextStep(h.jobs.all()[0])

    expect(next.kind).toBe('failed')
    expect(h.muapi.submit).toHaveBeenCalledTimes(1)
  })

  it('says it may have charged when the submit goes unanswered', async () => {
    const h = await started()
    h.muapi.submit.mockRejectedValueOnce(
      new MuapiError('timed out', { status: 0, code: 'TIMEOUT' }),
    )

    const next = await h.service.startNextStep(await finishFirstStep(h))

    expect(next).toMatchObject({ kind: 'failed', mayHaveCharged: true })
  })
})

describe('cancelling a step while it is being sent to MuAPI', () => {
  /** Makes the next submit wait until the test answers or fails it. */
  function holdSubmit(h: ChainHarness) {
    type Sent = Awaited<ReturnType<ChainHarness['muapi']['submit']>>
    let answer: (value: Sent) => void = () => undefined
    let fail: (err: Error) => void = () => undefined
    const sent = new Promise<Sent>((resolve, reject) => {
      answer = resolve
      fail = reject
    })
    h.muapi.submit.mockImplementationOnce(() => sent)
    return {
      accept: () =>
        answer({
          requestId: 'req-late',
          status: 'processing',
          endpoint: '',
          body: {},
        }),
      fail: () => fail(new MuapiError('no credit', { status: 402 })),
    }
  }

  async function untilSubmits(h: ChainHarness, calls: number) {
    for (let i = 0; i < 50 && h.muapi.submit.mock.calls.length < calls; i++) {
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(h.muapi.submit).toHaveBeenCalledTimes(calls)
  }

  /** Step 2 of three is on the wire when its user cancels the chain. */
  async function cancelledMidSubmit() {
    const h = chainHarness()
    await h.service.requestChain(threeSteps())
    const done = await finishFirstStep(h)
    const call = holdSubmit(h)
    const next = h.service.startNextStep(done)
    await untilSubmits(h, 2)
    await h.service.cancel(h.jobs.all()[1].id, USER)
    return { h, next, ...call }
  }

  it('starts nothing when MuAPI then accepts, and stores the request id', async () => {
    const { h, next, accept } = await cancelledMidSubmit()

    accept()

    await expect(next).resolves.toEqual({ kind: 'none' })
    expect(h.jobs.statuses()).toEqual(['delivering', 'cancelled', 'cancelled'])
    expect(h.jobs.all()[1]).toMatchObject({
      muapiRequestId: 'req-late',
      submittedAt: NOW,
    })
  })

  it('reports no failure when the call then fails', async () => {
    const { h, next, fail } = await cancelledMidSubmit()

    fail()

    await expect(next).resolves.toEqual({ kind: 'none' })
    expect(h.jobs.statuses()).toEqual(['delivering', 'cancelled', 'cancelled'])
    expect(h.jobs.all()[1]).toMatchObject({
      muapiRequestId: null,
      error: null,
    })
  })

  it.each(['accept', 'fail'] as const)(
    'leaves every step cancelled from the first one (%s)',
    async outcome => {
      const h = chainHarness()
      const call = holdSubmit(h)
      const request = h.service.requestChain(threeSteps())
      await untilSubmits(h, 1)
      await h.service.cancel(h.jobs.all()[0].id, USER)

      call[outcome]()
      await request

      expect(h.jobs.statuses()).toEqual(['cancelled', 'cancelled', 'cancelled'])
    },
  )
})

describe('a chain that starts from a video page link', () => {
  const chain = () => [
    draft({
      taskType: 'video-to-video',
      model: 'restyle',
      values: { prompt: 'make it snow' },
      inputs: [PAGE],
    }),
    draft({
      taskType: 'video-to-video',
      model: 'restyle',
      values: { prompt: 'as a cartoon' },
      inputs: [stepInput(1, 'video')],
    }),
  ]

  const downloaded = async (h: ChainHarness) => {
    const [first] = h.jobs.all()
    await h.jobs.update(first.id, {
      inputs: [
        {
          ...PAGE,
          kind: 'video',
          url: `${STORAGE}/videos/d1/0.mp4`,
          durationSec: 4,
        },
      ],
    })
    return first
  }

  it('is written down, then priced and started as one once fetched', async () => {
    const h = chainHarness()

    const result = await h.service.requestChain(chain())

    expect(result).toMatchObject({ kind: 'preparing' })
    expect(h.jobs.statuses()).toEqual(['preparing', 'waiting'])
    expect(h.muapi.estimateCost).not.toHaveBeenCalled()

    const first = await downloaded(h)
    const priced = await h.service.continuePrepared(first.id)

    // step 1 sets no length, so step 2 is priced as unknown and asks
    expect(priced).toMatchObject({ kind: 'needs_confirmation', costUsd: 0.64 })
    expect(h.jobs.statuses()).toEqual([
      'awaiting_confirmation',
      'awaiting_confirmation',
    ])
  })
})

describe('a chain with a video page link in a later step', () => {
  const swap = (from: number) =>
    draft({
      taskType: 'video-to-video',
      model: 'swap',
      values: { prompt: 'swap them for the wizard' },
      inputs: [PAGE, { ...stepInput(from), use: 'reference' }],
    })

  it.each([
    ['second', () => [draft(), swap(1)], ['preparing', 'waiting']],
    [
      'third',
      () => [draft(), draft(), swap(2)],
      ['preparing', 'waiting', 'waiting'],
    ],
  ])('is written down for a link in the %s step', async (_n, drafts, rows) => {
    const h = chainHarness([SWAP_MODEL])

    const result = await h.service.requestChain(drafts())

    expect(result).toMatchObject({ kind: 'preparing' })
    expect(h.jobs.statuses()).toEqual(rows)
    expect(h.muapi.estimateCost).not.toHaveBeenCalled()
    expect(h.muapi.submit).not.toHaveBeenCalled()
  })

  it('still checks the steps that fetch nothing before writing', async () => {
    const h = chainHarness([SWAP_MODEL])

    const result = await h.service.requestChain([
      draft({ values: {} }),
      swap(1),
    ])

    expect(result).toMatchObject({ kind: 'invalid', step: 0 })
    expect(h.jobs.rows.size).toBe(0)
  })
})
