import { Logger } from '@nestjs/common'

import {
  alternativesTo,
  ModelRequest,
} from 'src/generation/catalog/model-match'
import {
  CatalogModel,
  toCatalogModel,
} from 'src/generation/catalog/muapi-catalog.service'
import {
  CHARGED_STATUSES,
  GenerationInput,
  JobStatus,
  TaskType,
} from 'src/generation/generation.types'
import {
  DecideArgs,
  GuardDecision,
  GuardRefusal,
  Price,
  PriceOptions,
} from 'src/generation/guard/generation-guard.service'
import { InputError } from 'src/generation/inputs/generation-input-resolver.service'
import {
  GenerationJob,
  NewGenerationJob,
} from 'src/generation/jobs/generation-jobs.repository'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import {
  MuapiModel,
  MuapiModelDetail,
} from 'src/generation/muapi/muapi.schemas'
import {
  GenerationDraft,
  GenerationService,
  NOT_PREPARING,
  SHUTDOWN_DRAIN_MS,
  SUBMIT_GRACE_MS,
} from 'src/generation/service/generation.service'

const USER = '111111111111111111'
const OTHER = '222222222222222222'
const CHANNEL = '333333333333333333'
const NOW = new Date('2026-12-15T12:00:00Z')

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function listEntry(name: string, over: Partial<MuapiModel> = {}): MuapiModel {
  return {
    name,
    description: '',
    category: 'Text to Image',
    family: 'fam',
    costUsd: 0.1,
    dynamicPricing: false,
    endpoint: `/api/v1/${name}`,
    inputFields: [],
    requiredFields: [],
    enabled: true,
    comingSoon: false,
    ...over,
  }
}

function detailOf(
  name: string,
  properties: Record<string, Record<string, unknown>>,
  required: string[],
  over: Partial<MuapiModel> = {},
): MuapiModelDetail {
  return {
    ...listEntry(name, over),
    inputFields: Object.keys(properties),
    requiredFields: required,
    properties,
    required,
  }
}

const IMAGE_MODEL = detailOf(
  'flux-test',
  {
    prompt: { type: 'string' },
    aspect_ratio: { type: 'string', enum: ['1:1', '16:9'], default: '1:1' },
  },
  ['prompt'],
)

const VIDEO_EDIT = detailOf(
  'edit-test',
  {
    prompt: { type: 'string' },
    video_url: { type: 'string', field: 'video' },
    duration: { type: 'integer', minValue: 1, maxValue: 8 },
  },
  ['prompt', 'video_url'],
  { category: 'Video to Video' },
)

const IMAGE_ONLY_VIDEO = detailOf(
  'i2v-test',
  {
    prompt: { type: 'string' },
    image_url: { type: 'string', field: 'image' },
  },
  ['prompt', 'image_url'],
  { category: 'Image to Video' },
)

const DETAILS: Record<string, MuapiModelDetail> = {
  [IMAGE_MODEL.name]: IMAGE_MODEL,
  [VIDEO_EDIT.name]: VIDEO_EDIT,
  [IMAGE_ONLY_VIDEO.name]: IMAGE_ONLY_VIDEO,
}

function draft(over: Partial<GenerationDraft> = {}): GenerationDraft {
  return {
    user: { userId: USER, username: 'jeremy', displayName: 'Jeremy' },
    guildId: 'g1',
    channelId: CHANNEL,
    requestMessageId: 'm1',
    taskType: 'text-to-image' as TaskType,
    model: IMAGE_MODEL.name,
    values: { prompt: 'a red fox', aspect_ratio: '16:9' },
    inputs: [],
    promptSummary: 'a red fox',
    ...over,
  }
}

function video(over: Partial<GenerationInput> = {}): GenerationInput {
  return {
    ref: 'A1',
    kind: 'video',
    source: 'attachment',
    use: 'source',
    url: 'https://cdn.discordapp.com/a/clip.mp4',
    ...over,
  }
}

const PAGE: GenerationInput = {
  ref: 'L1',
  kind: 'page',
  source: 'page',
  use: 'source',
  url: 'https://www.instagram.com/reel/abc/',
}

const DOWNLOADED: GenerationInput = {
  ...PAGE,
  kind: 'video',
  url: 'https://storage.lilnas.io/videos/d1/part0.mp4',
  downloadJobId: 'd1',
}

function pageDraft(over: Partial<GenerationDraft> = {}): GenerationDraft {
  return draft({
    taskType: 'video-to-video',
    model: VIDEO_EDIT.name,
    values: { prompt: 'make it snow' },
    inputs: [PAGE],
    promptSummary: 'make it snow',
    ...over,
  })
}

/* -------------------------------------------------------------------------- */
/* Fakes                                                                      */
/* -------------------------------------------------------------------------- */

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

class FakeJobs {
  rows = new Map<string, GenerationJob>()
  insertCalls = 0
  private seq = 0

  insert = jest.fn(async (row: NewGenerationJob): Promise<GenerationJob> => {
    this.insertCalls += 1
    await tick()
    const created = {
      // `nanoid` is mocked to a constant in the test setup
      id: `${row.id}-${this.seq}`,
      userId: row.userId,
      userName: row.userName,
      guildId: row.guildId,
      channelId: row.channelId,
      requestMessageId: row.requestMessageId ?? null,
      status: row.status,
      taskType: row.taskType,
      model: row.model,
      endpoint: row.endpoint,
      body: row.body ?? null,
      inputs: row.inputs ?? [],
      promptSummary: row.promptSummary ?? '',
      estimatedCostUsd: row.estimatedCostUsd ?? null,
      costNote: row.costNote ?? null,
      muapiRequestId: null,
      outputs: [],
      error: null,
      deliveryMessageId: null,
      chainId: null,
      stepIndex: 0,
      nextPollAt: row.nextPollAt ?? null,
      pollCount: 0,
      deliveryAttempts: 0,
      createdAt: new Date(NOW.getTime() + this.seq++),
      updatedAt: NOW,
      submittedAt: null,
      completedAt: null,
    } satisfies GenerationJob
    this.rows.set(created.id, created)
    return { ...created }
  })

  findById = jest.fn(async (id: string) => {
    await tick()
    const row = this.rows.get(id)
    return row ? { ...row } : null
  })

  update = jest.fn(async (id: string, patch: Partial<NewGenerationJob>) => {
    await tick()
    const row = this.rows.get(id)
    if (!row) return null
    Object.assign(row, patch)
    return { ...row }
  })

  transition = jest.fn(
    async (
      id: string,
      from: JobStatus | JobStatus[],
      patch: Partial<NewGenerationJob>,
    ) => {
      await tick()
      const row = this.rows.get(id)
      const allowed = Array.isArray(from) ? from : [from]
      if (!row || !allowed.includes(row.status)) return null
      Object.assign(row, patch)
      return { ...row }
    },
  )

  listDuePolls = jest.fn(async (now: Date) =>
    [...this.rows.values()].filter(
      r => r.status === 'submitted' && r.nextPollAt && r.nextPollAt <= now,
    ),
  )

  latestAwaitingConfirmation = jest.fn(
    async (userId: string, channelId: string) =>
      [...this.rows.values()]
        .filter(
          r =>
            r.userId === userId &&
            r.channelId === channelId &&
            r.status === 'awaiting_confirmation',
        )
        .pop() ?? null,
  )

  recentForUser = jest.fn(
    async (userId: string, channelId: string, limit: number) =>
      [...this.rows.values()]
        .filter(r => r.userId === userId && r.channelId === channelId)
        .slice(-limit)
        .reverse(),
  )

  spent(userId: string): number {
    return [...this.rows.values()]
      .filter(
        r =>
          r.userId === userId &&
          (CHARGED_STATUSES.includes(r.status) ||
            (r.status === 'cancelled' && r.muapiRequestId !== null)),
      )
      .reduce((sum, r) => sum + (r.estimatedCostUsd ?? 0), 0)
  }

  only(): GenerationJob {
    expect(this.rows.size).toBe(1)
    return [...this.rows.values()][0]
  }
}

interface GuardConfig {
  precheck: GuardRefusal | null
  price: Price | Error
  autoRunMaxUsd: number
  dailyCapUsd: number
  refuseDecide: GuardRefusal | null
}

/** A guard with the real rules in miniature, reading spend from the fake jobs. */
class FakeGuard {
  config: GuardConfig = {
    precheck: null,
    price: { costUsd: 0.1, lengthUnknown: false },
    autoRunMaxUsd: 0.25,
    dailyCapUsd: 10,
    refuseDecide: null,
  }

  constructor(private readonly jobs: FakeJobs) {}

  precheck = jest.fn(async (): Promise<GuardRefusal | null> => {
    await tick()
    return this.config.precheck
  })

  price = jest.fn<
    Promise<Price>,
    [string, Record<string, unknown>, PriceOptions?]
  >(async () => {
    await tick()
    if (this.config.price instanceof Error) throw this.config.price
    return this.config.price
  })

  decide = jest.fn(async (args: DecideArgs): Promise<GuardDecision> => {
    await tick()
    if (this.config.refuseDecide) return this.config.refuseDecide
    const spent = this.jobs.spent(args.userId)
    if (spent + args.costUsd > this.config.dailyCapUsd) {
      return {
        action: 'refuse',
        reason: 'daily_cap',
        message: 'over the limit',
      }
    }
    if (
      !args.confirmed &&
      (args.lengthUnknown || args.costUsd >= this.config.autoRunMaxUsd)
    ) {
      return args.note
        ? { action: 'confirm', costUsd: args.costUsd, note: args.note }
        : { action: 'confirm', costUsd: args.costUsd }
    }
    return { action: 'run', costUsd: args.costUsd }
  })
}

function setup() {
  const jobs = new FakeJobs()
  const guard = new FakeGuard(jobs)
  const submit = jest.fn<
    Promise<{ requestId: string; status: string }>,
    [string, Record<string, unknown>]
  >(async () => ({ requestId: 'req-1', status: 'pending' }))
  const client = { configured: true, submit }
  const catalogList: CatalogModel[] = [toCatalogModel(IMAGE_ONLY_VIDEO)!]
  const catalog = {
    detail: jest.fn(async (name: string) => {
      const found = DETAILS[name]
      if (!found) throw new MuapiError('not found', { status: 404 })
      return found
    }),
    get: jest.fn(async (name: string) => {
      const found = DETAILS[name]
      return found ? toCatalogModel(listEntry(name, found)) : null
    }),
    alternatives: jest.fn(async (name: string, request: ModelRequest) =>
      alternativesTo(catalogList, name, request),
    ),
  }
  const resolver = {
    ready: jest.fn(async (inputs: GenerationInput[]) => inputs),
  }
  const service = new GenerationService(
    client as never,
    catalog as never,
    guard as never,
    jobs as never,
    resolver as never,
    { now: () => NOW.getTime() },
  )
  return {
    service,
    jobs,
    guard,
    client,
    submit,
    catalog,
    catalogList,
    resolver,
  }
}

/** Put the guard in the "ask first" band. */
function pricey(guard: FakeGuard, costUsd = 1) {
  guard.config.price = { costUsd, lengthUnknown: false }
}

/** Lets the request run until MuAPI has been called. */
async function untilSent(submit: jest.Mock): Promise<void> {
  for (let i = 0; i < 50 && submit.mock.calls.length === 0; i++) {
    await tick()
  }
  expect(submit).toHaveBeenCalledTimes(1)
}

/** A submit that answers, or fails, when the test says so. */
function held() {
  let release: (value: { requestId: string; status: string }) => void = () =>
    undefined
  let fail: (err: Error) => void = () => undefined
  const sent = new Promise<{ requestId: string; status: string }>(
    (resolve, reject) => {
      release = resolve
      fail = reject
    },
  )
  return { sent, release, fail }
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

describe('GenerationService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  describe('precheck', () => {
    it('passes the guard refusal through as reason and message', async () => {
      const { service, guard } = setup()
      guard.config.precheck = {
        action: 'refuse',
        reason: 'disabled',
        message: 'off',
      }
      await expect(service.precheck(USER)).resolves.toEqual({
        reason: 'disabled',
        message: 'off',
      })
    })

    it('returns null when the guard lets the user through', async () => {
      const { service } = setup()
      await expect(service.precheck(USER)).resolves.toBeNull()
    })
  })

  describe('request: running', () => {
    it('submits a cheap request and records the submitted row', async () => {
      const { service, jobs, submit } = setup()

      const result = await service.request(draft())

      expect(result.kind).toBe('submitted')
      expect(submit).toHaveBeenCalledTimes(1)
      expect(submit).toHaveBeenCalledWith(IMAGE_MODEL.endpoint, {
        prompt: 'a red fox',
        aspect_ratio: '16:9',
      })
      const row = jobs.only()
      expect(row).toMatchObject({
        status: 'submitted',
        userId: USER,
        userName: 'Jeremy',
        guildId: 'g1',
        channelId: CHANNEL,
        requestMessageId: 'm1',
        taskType: 'text-to-image',
        model: 'flux-test',
        endpoint: IMAGE_MODEL.endpoint,
        promptSummary: 'a red fox',
        estimatedCostUsd: 0.1,
        costNote: null,
        muapiRequestId: 'req-1',
        submittedAt: NOW,
        nextPollAt: NOW,
        error: null,
      })
      expect(row.id).toMatch(/^gen_/)
      if (result.kind === 'submitted') {
        expect(result.job.muapiRequestId).toBe('req-1')
      }
    })

    it('gives the row a poll time before the submit returns, so a restart cannot strand it', async () => {
      const { service, jobs, submit } = setup()
      // the bot dies while MuAPI is still answering: the submit never returns
      submit.mockReturnValue(new Promise(() => undefined))

      void service.request(draft())
      for (let i = 0; i < 20; i += 1) await tick()

      expect(submit).toHaveBeenCalledTimes(1)
      const row = jobs.only()
      expect(row.status).toBe('submitted')
      expect(row.muapiRequestId).toBeNull()
      // the poller only reaches rows with a poll time; past the submit timeout
      expect(row.nextPollAt).toEqual(new Date(NOW.getTime() + SUBMIT_GRACE_MS))
      expect(SUBMIT_GRACE_MS).toBeGreaterThan(15_000)
    })

    it('uses the username when the user has no display name', async () => {
      const { service, jobs } = setup()
      await service.request(
        draft({ user: { userId: USER, username: 'jeremy' } }),
      )
      expect(jobs.only().userName).toBe('jeremy')
    })
  })

  describe('request: readying inputs', () => {
    const edit = (inputs: GenerationInput[]) =>
      draft({
        model: VIDEO_EDIT.name,
        taskType: 'video-to-video',
        values: { prompt: 'make it snow' },
        inputs,
      })

    it('sends, prices and stores the readied inputs', async () => {
      const { service, jobs, guard, submit, resolver } = setup()
      const chosen = video({ source: 'history', url: undefined })
      const fresh = {
        ...chosen,
        url: 'https://cdn.test/new.mp4',
        durationSec: 4,
      }
      resolver.ready.mockResolvedValueOnce([fresh])

      const result = await service.request(edit([chosen]))

      expect(result.kind).toBe('submitted')
      expect(resolver.ready).toHaveBeenCalledWith([chosen])
      expect(submit.mock.calls[0][1]).toMatchObject({ video_url: fresh.url })
      expect(guard.price.mock.calls[0][2]).toMatchObject({ sourceVideoSec: 4 })
      expect(jobs.only().inputs).toEqual([fresh])
    })

    it('answers an InputError with its message and writes no row', async () => {
      const { service, jobs, submit, resolver } = setup()
      resolver.ready.mockRejectedValueOnce(
        new InputError('that attachment is gone, attach it again'),
      )

      await expect(service.request(edit([video()]))).resolves.toEqual({
        kind: 'error',
        message: 'that attachment is gone, attach it again',
      })
      expect(jobs.insertCalls).toBe(0)
      expect(submit).not.toHaveBeenCalled()
    })

    it('lets any other failure through', async () => {
      const { service, resolver } = setup()
      resolver.ready.mockRejectedValueOnce(new Error('boom'))

      await expect(service.request(edit([video()]))).rejects.toThrow('boom')
    })

    it('does not ready inputs for a user the precheck refuses', async () => {
      const { service, guard, resolver } = setup()
      guard.config.precheck = {
        action: 'refuse',
        reason: 'not_allowed',
        message: 'no',
      }

      await service.request(edit([video()]))

      expect(resolver.ready).not.toHaveBeenCalled()
    })
  })

  describe('request: confirmation', () => {
    it('stores an awaiting_confirmation row and does not submit', async () => {
      const { service, jobs, guard, submit } = setup()
      guard.config.price = {
        costUsd: 1.5,
        lengthUnknown: true,
        note: 'could not read the length',
      }

      const result = await service.request(draft())

      expect(result).toMatchObject({
        kind: 'needs_confirmation',
        costUsd: 1.5,
        note: 'could not read the length',
      })
      expect(submit).not.toHaveBeenCalled()
      expect(jobs.only()).toMatchObject({
        status: 'awaiting_confirmation',
        estimatedCostUsd: 1.5,
        costNote: 'could not read the length',
        muapiRequestId: null,
        submittedAt: null,
        nextPollAt: null,
        body: { prompt: 'a red fox', aspect_ratio: '16:9' },
        endpoint: IMAGE_MODEL.endpoint,
      })
    })

    it('leaves the note off when there is none', async () => {
      const { service, guard } = setup()
      pricey(guard)
      const result = await service.request(draft())
      expect(result).not.toHaveProperty('note')
    })

    it('keeps the inputs on the row', async () => {
      const { service, jobs, guard } = setup()
      pricey(guard)
      const input = video({ durationSec: 4 })
      await service.request(
        draft({
          taskType: 'video-to-video',
          model: VIDEO_EDIT.name,
          values: { prompt: 'make it rain' },
          inputs: [input],
        }),
      )
      expect(jobs.only().inputs).toEqual([input])
    })
  })

  describe('request: refusals write no row and never submit', () => {
    it('refuses on the precheck before loading anything', async () => {
      const { service, jobs, guard, submit, catalog } = setup()
      guard.config.precheck = {
        action: 'refuse',
        reason: 'not_allowed',
        message: 'no',
      }

      await expect(service.request(draft())).resolves.toEqual({
        kind: 'refused',
        reason: 'not_allowed',
        message: 'no',
      })
      expect(catalog.detail).not.toHaveBeenCalled()
      expect(jobs.insertCalls).toBe(0)
      expect(submit).not.toHaveBeenCalled()
    })

    it('returns incapable with reasons and alternatives when media does not fit', async () => {
      const { service, jobs, submit, catalog } = setup()

      const result = await service.request(
        draft({
          taskType: 'image-to-video',
          model: IMAGE_ONLY_VIDEO.name,
          values: { prompt: 'x' },
          inputs: [video()],
        }),
      )

      expect(result.kind).toBe('incapable')
      if (result.kind === 'incapable') {
        expect(result.reasons).toEqual([
          'i2v-test takes no source video and needs a source image',
        ])
        expect(Array.isArray(result.alternatives)).toBe(true)
      }
      expect(catalog.alternatives).toHaveBeenCalledWith(
        IMAGE_ONLY_VIDEO.name,
        expect.objectContaining({ taskType: 'image-to-video' }),
      )
      expect(jobs.insertCalls).toBe(0)
      expect(submit).not.toHaveBeenCalled()
    })

    it('offers models that can take the media as alternatives', async () => {
      const { service, catalogList } = setup()
      catalogList.push(
        toCatalogModel(
          listEntry('frames-i2v', {
            category: 'Image to Video',
            inputFields: ['prompt', 'image_url', 'last_image'],
            requiredFields: ['prompt'],
          }),
        )!,
      )

      const result = await service.request(
        draft({
          taskType: 'image-to-video',
          model: IMAGE_ONLY_VIDEO.name,
          values: { prompt: 'x' },
          inputs: [
            video({ kind: 'image', ref: 'A1' }),
            video({ kind: 'image', ref: 'A2' }),
          ],
        }),
      )

      expect(result.kind).toBe('incapable')
      if (result.kind === 'incapable') {
        expect(result.alternatives.map(m => m.name)).toEqual(['frames-i2v'])
      }
    })

    it('returns invalid when a value breaks the schema', async () => {
      const { service, jobs, submit } = setup()

      const result = await service.request(
        draft({ values: { aspect_ratio: '16:9' } }),
      )

      expect(result).toEqual({
        kind: 'invalid',
        issues: [{ field: 'prompt', message: 'prompt is required' }],
      })
      expect(jobs.insertCalls).toBe(0)
      expect(submit).not.toHaveBeenCalled()
    })

    it('refuses with estimate_failed when pricing throws', async () => {
      const { service, jobs, guard, submit } = setup()
      guard.config.price = new Error('estimate down')

      const result = await service.request(draft())

      expect(result).toMatchObject({
        kind: 'refused',
        reason: 'estimate_failed',
      })
      expect(guard.decide).not.toHaveBeenCalled()
      expect(jobs.insertCalls).toBe(0)
      expect(submit).not.toHaveBeenCalled()
    })

    it('returns the guard refusal from decide', async () => {
      const { service, jobs, guard, submit } = setup()
      guard.config.refuseDecide = {
        action: 'refuse',
        reason: 'daily_cap',
        message: 'over the limit',
      }

      await expect(service.request(draft())).resolves.toEqual({
        kind: 'refused',
        reason: 'daily_cap',
        message: 'over the limit',
      })
      expect(guard.decide).toHaveBeenCalledWith(
        expect.objectContaining({ confirmed: false }),
      )
      expect(jobs.insertCalls).toBe(0)
      expect(submit).not.toHaveBeenCalled()
    })

    it('returns an error when the model schema cannot be loaded', async () => {
      const { service, jobs, submit } = setup()

      const result = await service.request(draft({ model: 'no-such-model' }))

      expect(result.kind).toBe('error')
      expect(jobs.insertCalls).toBe(0)
      expect(submit).not.toHaveBeenCalled()
    })
  })

  describe('request: pricing arguments', () => {
    const edit = (inputs: GenerationInput[], values = {}) =>
      draft({
        taskType: 'video-to-video',
        model: VIDEO_EDIT.name,
        values: { prompt: 'make it rain', ...values },
        inputs,
      })

    it("passes the source video's length and the model's duration maximum", async () => {
      const { service, guard } = setup()

      await service.request(edit([video({ durationSec: 4.2 })]))

      expect(guard.price).toHaveBeenCalledWith(
        'edit-test',
        { prompt: 'make it rain', video_url: video().url },
        { sourceVideoSec: 4.2, maxDuration: 8 },
      )
    })

    it("passes 'unknown' when the source video has no length", async () => {
      const { service, guard } = setup()

      await service.request(edit([video()]))

      expect(guard.price.mock.calls[0][2]).toEqual({
        sourceVideoSec: 'unknown',
        maxDuration: 8,
      })
    })

    it('passes no length when there is no source video', async () => {
      const { service, guard } = setup()

      await service.request(draft())

      expect(guard.price.mock.calls[0][2]).toEqual({
        sourceVideoSec: undefined,
        maxDuration: undefined,
      })
    })
  })

  describe('request: a duration the model has no field for', () => {
    it('never reaches the submitted body', async () => {
      const { service, guard, submit } = setup()

      await service.request(
        draft({ values: { prompt: 'a red fox', duration: 8 } }),
      )

      const [, body] = submit.mock.calls[0]
      expect(body).not.toHaveProperty('duration')
      expect(guard.price.mock.calls[0][1]).not.toHaveProperty('duration')
    })

    it('keeps a duration the model does take', async () => {
      const { service, submit } = setup()

      await service.request(
        draft({
          taskType: 'video-to-video',
          model: VIDEO_EDIT.name,
          values: { prompt: 'x', duration: 6 },
          inputs: [video({ durationSec: 6 })],
        }),
      )

      expect(submit.mock.calls[0][1]).toMatchObject({ duration: 6 })
    })
  })

  describe('request: a failed submit', () => {
    it('marks the row failed, tells the user and does not retry', async () => {
      const { service, jobs, submit } = setup()
      submit.mockRejectedValue(
        new MuapiError('MuAPI submit failed with 402: not enough credit', {
          status: 402,
        }),
      )

      const result = await service.request(draft())

      expect(result).toEqual({
        kind: 'error',
        message:
          "i couldn't start that generation: MuAPI submit failed with 402: not enough credit",
      })
      expect(submit).toHaveBeenCalledTimes(1)
      expect(jobs.only()).toMatchObject({
        status: 'failed',
        error: 'MuAPI submit failed with 402: not enough credit',
        muapiRequestId: null,
        submittedAt: null,
      })
    })

    it('gives a plain message for an error that is not MuAPI’s', async () => {
      const { service, jobs, submit } = setup()
      submit.mockRejectedValue(new Error('socket hang up'))

      const result = await service.request(draft())

      expect(result.kind).toBe('error')
      if (result.kind === 'error') {
        expect(result.message).not.toContain('socket')
      }
      expect(jobs.only()).toMatchObject({
        status: 'failed',
        error: 'socket hang up',
      })
    })

    it.each([
      ['TIMEOUT', 0, 'MuAPI POST /api/v1/x timed out after 15000ms'],
      ['NETWORK_ERROR', 0, 'MuAPI POST /api/v1/x failed: fetch failed'],
      ['INVALID_RESPONSE', 200, 'MuAPI submit response did not match'],
    ])(
      'says MuAPI may still have charged after a %s, and does not resend',
      async (code, status, text) => {
        const { service, jobs, submit } = setup()
        submit.mockRejectedValue(new MuapiError(text, { status, code }))

        const result = await service.request(draft())

        expect(result).toEqual({
          kind: 'error',
          message:
            "i didn't get a proper answer from MuAPI, so i can't tell if that generation started. MuAPI may still have charged for it. i didn't resend it, so ask again if you still want it.",
          mayHaveCharged: true,
        })
        expect(submit).toHaveBeenCalledTimes(1)
        expect(jobs.only()).toMatchObject({
          status: 'failed',
          error: `no answer from MuAPI, so it may still have charged: ${text}`,
          muapiRequestId: null,
        })
      },
    )

    it('does not count a failed job against the cap', async () => {
      const { service, jobs, submit } = setup()
      submit.mockRejectedValue(new Error('boom'))

      await service.request(draft())

      expect(jobs.spent(USER)).toBe(0)
    })
  })

  describe('shutdown while a submit is in flight', () => {
    it('waits for the request id to be stored before it lets the shutdown go on', async () => {
      const { service, jobs, submit } = setup()
      const { sent, release } = held()
      submit.mockReturnValue(sent)

      const request = service.request(draft())
      await untilSent(submit)
      expect(jobs.only().muapiRequestId).toBeNull()

      let closed = false
      const shutdown = service.onModuleDestroy().then(() => {
        closed = true
      })
      await new Promise(resolve => setImmediate(resolve))
      expect(closed).toBe(false)

      release({ requestId: 'req_1', status: 'pending' })
      await shutdown
      expect(jobs.only()).toMatchObject({
        status: 'submitted',
        muapiRequestId: 'req_1',
      })
      await expect(request).resolves.toMatchObject({ kind: 'submitted' })
    })

    it('waits for a confirmed job the same way', async () => {
      const { service, jobs, guard, submit } = setup()
      pricey(guard, 1.5)
      const asked = await service.request(draft())
      if (asked.kind !== 'needs_confirmation') throw new Error('not asked')

      const { sent, release } = held()
      submit.mockReturnValue(sent)
      const confirm = service.confirm(asked.job.id, USER)
      await untilSent(submit)

      let closed = false
      const shutdown = service.onModuleDestroy().then(() => {
        closed = true
      })
      await new Promise(resolve => setImmediate(resolve))
      expect(closed).toBe(false)

      release({ requestId: 'req_2', status: 'pending' })
      await shutdown
      await confirm
      expect(jobs.only().muapiRequestId).toBe('req_2')
    })

    it('does not wait forever for a submit that never answers', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
      try {
        const { service, submit } = setup()
        submit.mockReturnValue(new Promise(() => undefined))
        void service.request(draft())
        await untilSent(submit)

        let closed = false
        const shutdown = service.onModuleDestroy().then(() => {
          closed = true
        })
        await jest.advanceTimersByTimeAsync(SHUTDOWN_DRAIN_MS - 2)
        expect(closed).toBe(false)
        await jest.advanceTimersByTimeAsync(2)
        await shutdown
        expect(closed).toBe(true)
      } finally {
        jest.useRealTimers()
      }
    })

    it('returns at once when nothing is in flight', async () => {
      const { service } = setup()
      await expect(service.onModuleDestroy()).resolves.toBeUndefined()
    })
  })

  describe('request: one user near the cap', () => {
    it('lets only one of two concurrent requests run', async () => {
      const { service, jobs, guard, submit } = setup()
      guard.config.dailyCapUsd = 1
      guard.config.autoRunMaxUsd = 10
      guard.config.price = { costUsd: 0.6, lengthUnknown: false }

      const results = await Promise.all([
        service.request(draft()),
        service.request(draft()),
      ])

      expect(results.map(r => r.kind).sort()).toEqual(['refused', 'submitted'])
      expect(submit).toHaveBeenCalledTimes(1)
      expect(jobs.rows.size).toBe(1)
    })

    it('does not make different users wait for each other', async () => {
      const { service, guard, submit } = setup()
      guard.config.dailyCapUsd = 1
      guard.config.autoRunMaxUsd = 10
      guard.config.price = { costUsd: 0.6, lengthUnknown: false }

      const results = await Promise.all([
        service.request(draft()),
        service.request(draft({ user: { userId: OTHER, username: 'other' } })),
      ])

      expect(results.map(r => r.kind)).toEqual(['submitted', 'submitted'])
      expect(submit).toHaveBeenCalledTimes(2)
    })
  })

  describe('confirm', () => {
    async function awaiting() {
      const ctx = setup()
      pricey(ctx.guard, 1.5)
      const asked = await ctx.service.request(draft())
      if (asked.kind !== 'needs_confirmation') throw new Error('setup')
      ctx.guard.decide.mockClear()
      ctx.guard.precheck.mockClear()
      return { ...ctx, job: asked.job }
    }

    it('submits the stored body and records the submit', async () => {
      const { service, jobs, guard, submit, job } = await awaiting()

      const result = await service.confirm(job.id, USER)

      expect(result.kind).toBe('submitted')
      expect(guard.decide).toHaveBeenCalledWith({
        userId: USER,
        costUsd: 1.5,
        lengthUnknown: false,
        confirmed: true,
      })
      expect(submit).toHaveBeenCalledTimes(1)
      expect(submit).toHaveBeenCalledWith(IMAGE_MODEL.endpoint, {
        prompt: 'a red fox',
        aspect_ratio: '16:9',
      })
      expect(jobs.only()).toMatchObject({
        status: 'submitted',
        muapiRequestId: 'req-1',
        submittedAt: NOW,
        nextPollAt: NOW,
      })
    })

    it('gives the claimed row a poll time before the submit returns', async () => {
      const { service, jobs, submit, job } = await awaiting()
      submit.mockReturnValue(new Promise(() => undefined))

      void service.confirm(job.id, USER)
      for (let i = 0; i < 20; i += 1) await tick()

      const row = jobs.only()
      expect(row.status).toBe('submitted')
      expect(row.muapiRequestId).toBeNull()
      expect(row.nextPollAt).toEqual(new Date(NOW.getTime() + SUBMIT_GRACE_MS))
    })

    it('refuses with not_found for a different user', async () => {
      const { service, jobs, submit, job } = await awaiting()

      const result = await service.confirm(job.id, OTHER)

      expect(result).toMatchObject({ kind: 'refused', reason: 'not_found' })
      expect(submit).not.toHaveBeenCalled()
      expect(jobs.only().status).toBe('awaiting_confirmation')
    })

    it('refuses with not_found for an unknown id', async () => {
      const { service, submit } = await awaiting()

      const result = await service.confirm('gen_missing', USER)

      expect(result).toMatchObject({ kind: 'refused', reason: 'not_found' })
      expect(submit).not.toHaveBeenCalled()
    })

    it('refuses with not_found for a job already submitted', async () => {
      const { service, submit, job } = await awaiting()
      await service.confirm(job.id, USER)
      submit.mockClear()

      const result = await service.confirm(job.id, USER)

      expect(result).toMatchObject({ kind: 'refused', reason: 'not_found' })
      expect(submit).not.toHaveBeenCalled()
    })

    it('refuses when the cap was reached since, leaving the job waiting', async () => {
      const { service, jobs, guard, submit, job } = await awaiting()
      guard.config.refuseDecide = {
        action: 'refuse',
        reason: 'daily_cap',
        message: 'over the limit',
      }

      const result = await service.confirm(job.id, USER)

      expect(result).toEqual({
        kind: 'refused',
        reason: 'daily_cap',
        message: 'over the limit',
      })
      expect(submit).not.toHaveBeenCalled()
      expect(jobs.only().status).toBe('awaiting_confirmation')
    })

    it('refuses when the precheck now says no', async () => {
      const { service, guard, submit, job } = await awaiting()
      guard.config.precheck = {
        action: 'refuse',
        reason: 'user_concurrency',
        message: 'busy',
      }

      await expect(service.confirm(job.id, USER)).resolves.toMatchObject({
        kind: 'refused',
        reason: 'user_concurrency',
      })
      expect(submit).not.toHaveBeenCalled()
    })

    it('submits once when two yeses arrive together', async () => {
      const { service, submit, job } = await awaiting()

      const results = await Promise.all([
        service.confirm(job.id, USER),
        service.confirm(job.id, USER),
      ])

      expect(results.map(r => r.kind).sort()).toEqual(['refused', 'submitted'])
      expect(submit).toHaveBeenCalledTimes(1)
    })

    it('submits once even if the lock is bypassed (compare-and-set)', async () => {
      const { service, jobs, submit, job } = await awaiting()
      // A second process: the row moves on between the read and the claim.
      jobs.findById.mockImplementation(async (id: string) => {
        const row = jobs.rows.get(id)
        return row ? { ...row, status: 'awaiting_confirmation' as const } : null
      })

      const results = await Promise.all([
        service.confirm(job.id, USER),
        service.confirm(job.id, USER),
      ])

      expect(results.map(r => r.kind).sort()).toEqual(['refused', 'submitted'])
      expect(submit).toHaveBeenCalledTimes(1)
    })

    it('marks the job failed when the submit throws, without a retry', async () => {
      const { service, jobs, submit, job } = await awaiting()
      submit.mockRejectedValue(new Error('boom'))

      const result = await service.confirm(job.id, USER)

      expect(result.kind).toBe('error')
      expect(submit).toHaveBeenCalledTimes(1)
      expect(jobs.only()).toMatchObject({ status: 'failed', error: 'boom' })
    })
  })

  describe('cancel', () => {
    async function jobIn(status: JobStatus, userId = USER) {
      const ctx = setup()
      const created = await ctx.jobs.insert({
        id: `gen_${status}`,
        userId,
        userName: 'x',
        guildId: 'g',
        channelId: CHANNEL,
        status,
        taskType: 'text-to-image',
        model: 'flux-test',
        endpoint: '/api/v1/flux-test',
      })
      return { ...ctx, job: created }
    }

    it.each<JobStatus>([
      'awaiting_confirmation',
      'preparing',
      'waiting',
      'submitted',
    ])('cancels a %s job of the same user', async status => {
      const { service, jobs, job } = await jobIn(status)

      const result = await service.cancel(job.id, USER)

      expect(result?.status).toBe('cancelled')
      expect(jobs.rows.get(job.id)?.status).toBe('cancelled')
    })

    it('returns null for someone else’s job and leaves it alone', async () => {
      const { service, jobs, job } = await jobIn('submitted')

      await expect(service.cancel(job.id, OTHER)).resolves.toBeNull()
      expect(jobs.rows.get(job.id)?.status).toBe('submitted')
    })

    it.each<JobStatus>(['delivering', 'completed', 'failed', 'cancelled'])(
      'returns null for a %s job',
      async status => {
        const { service, jobs, job } = await jobIn(status)

        await expect(service.cancel(job.id, USER)).resolves.toBeNull()
        expect(jobs.rows.get(job.id)?.status).toBe(status)
      },
    )

    it('returns null for an unknown id', async () => {
      const { service } = setup()
      await expect(service.cancel('gen_missing', USER)).resolves.toBeNull()
    })

    it('keeps a job MuAPI already accepted in the daily spend after a cancel', async () => {
      const { service, guard, jobs } = setup()
      pricey(guard, 4.5)
      const asked = await service.request(draft())
      if (asked.kind !== 'needs_confirmation') throw new Error('setup')
      await service.confirm(asked.job.id, USER)
      expect(jobs.spent(USER)).toBe(4.5)

      await service.cancel(asked.job.id, USER)

      expect(jobs.rows.get(asked.job.id)?.status).toBe('cancelled')
      expect(jobs.spent(USER)).toBe(4.5)
    })

    it('does not let confirm-then-cancel dodge the daily cap', async () => {
      const { service, guard } = setup()
      pricey(guard, 4.5)
      const kinds: string[] = []
      for (let i = 0; i < 3; i += 1) {
        const asked = await service.request(draft())
        if (asked.kind !== 'needs_confirmation') {
          kinds.push(asked.kind)
          continue
        }
        const confirmed = await service.confirm(asked.job.id, USER)
        kinds.push(confirmed.kind)
        await service.cancel(asked.job.id, USER)
      }
      expect(kinds).toEqual(['submitted', 'submitted', 'refused'])
    })

    it('stops counting a cancelled job MuAPI never received', async () => {
      const { service, guard, jobs } = setup()
      pricey(guard, 4.5)
      const asked = await service.request(draft())
      if (asked.kind !== 'needs_confirmation') throw new Error('setup')

      await service.cancel(asked.job.id, USER)

      expect(jobs.spent(USER)).toBe(0)
    })
  })

  describe('cancel while a submit is in flight', () => {
    /** A request whose submit is on the wire, cancelled by its user. */
    async function cancelledMidSubmit() {
      const ctx = setup()
      const call = held()
      ctx.submit.mockReturnValue(call.sent)
      const request = ctx.service.request(draft())
      await untilSent(ctx.submit)
      const { id } = ctx.jobs.only()
      await expect(ctx.service.cancel(id, USER)).resolves.toMatchObject({
        status: 'cancelled',
      })
      return { ...ctx, ...call, request }
    }

    it('stays cancelled when MuAPI then accepts, and stores the request id', async () => {
      const { jobs, release, request } = await cancelledMidSubmit()

      release({ requestId: 'req_1', status: 'pending' })

      await expect(request).resolves.toMatchObject({
        kind: 'submitted',
        job: { status: 'cancelled', muapiRequestId: 'req_1' },
      })
      expect(jobs.only()).toMatchObject({
        status: 'cancelled',
        muapiRequestId: 'req_1',
        submittedAt: NOW,
        nextPollAt: new Date(NOW.getTime() + SUBMIT_GRACE_MS),
      })
      expect(jobs.spent(USER)).toBe(0.1)
      const later = new Date(NOW.getTime() + 2 * SUBMIT_GRACE_MS)
      await expect(jobs.listDuePolls(later)).resolves.toEqual([])
    })

    it('stays cancelled, not failed, when the call then fails', async () => {
      const { jobs, fail, request } = await cancelledMidSubmit()

      fail(new Error('boom'))

      await expect(request).resolves.toMatchObject({ kind: 'error' })
      expect(jobs.only()).toMatchObject({
        status: 'cancelled',
        muapiRequestId: null,
        error: null,
      })
    })
  })

  describe('pendingConfirmation and recent', () => {
    it('finds the user’s waiting confirmation in the channel', async () => {
      const { service, guard } = setup()
      pricey(guard)
      const asked = await service.request(draft())
      if (asked.kind !== 'needs_confirmation') throw new Error('setup')

      await expect(
        service.pendingConfirmation(USER, CHANNEL),
      ).resolves.toMatchObject({ id: asked.job.id })
      await expect(service.pendingConfirmation(OTHER, CHANNEL)).resolves.toBe(
        null,
      )
    })

    it('lists the user’s recent jobs with a default limit', async () => {
      const { service, jobs } = setup()

      await service.recent(USER, CHANNEL)
      await service.recent(USER, CHANNEL, 2)

      expect(jobs.recentForUser).toHaveBeenNthCalledWith(1, USER, CHANNEL, 5)
      expect(jobs.recentForUser).toHaveBeenNthCalledWith(2, USER, CHANNEL, 2)
    })
  })

  describe('request: a link to a video page', () => {
    it('writes a preparing row and prices, sends and fetches nothing', async () => {
      const { service, jobs, guard, resolver, submit } = setup()

      const result = await service.request(pageDraft())

      expect(result.kind).toBe('preparing')
      expect(jobs.only()).toMatchObject({
        status: 'preparing',
        userId: USER,
        userName: 'Jeremy',
        guildId: 'g1',
        channelId: CHANNEL,
        requestMessageId: 'm1',
        taskType: 'video-to-video',
        model: VIDEO_EDIT.name,
        endpoint: VIDEO_EDIT.endpoint,
        body: { draft: { values: { prompt: 'make it snow' } } },
        inputs: [PAGE],
        promptSummary: 'make it snow',
        estimatedCostUsd: null,
      })
      expect(resolver.ready).not.toHaveBeenCalled()
      expect(guard.price).not.toHaveBeenCalled()
      expect(submit).not.toHaveBeenCalled()
    })

    it('writes no row when the precheck refuses', async () => {
      const { service, jobs, guard } = setup()
      guard.config.precheck = {
        action: 'refuse',
        reason: 'user_concurrency',
        message: 'wait',
      }

      await expect(service.request(pageDraft())).resolves.toMatchObject({
        kind: 'refused',
        reason: 'user_concurrency',
      })
      expect(jobs.insertCalls).toBe(0)
    })

    it('checks the cap again under the lock, so two links at once cannot both pass', async () => {
      const { service, jobs, guard } = setup()
      guard.precheck.mockImplementation(async () => {
        await tick()
        return jobs.rows.size > 0
          ? { action: 'refuse', reason: 'user_concurrency', message: 'wait' }
          : null
      })

      const results = await Promise.all([
        service.request(pageDraft()),
        service.request(pageDraft()),
      ])

      expect(results.map(result => result.kind).sort()).toEqual([
        'preparing',
        'refused',
      ])
      expect(jobs.insertCalls).toBe(1)
    })
  })

  describe('continuePrepared', () => {
    /** A preparing row whose video has been downloaded. */
    async function downloaded(
      ctx: ReturnType<typeof setup>,
      over: Partial<GenerationDraft> = {},
    ): Promise<string> {
      await ctx.service.request(pageDraft(over))
      const { id } = ctx.jobs.only()
      await ctx.jobs.update(id, { inputs: [DOWNLOADED] })
      return id
    }

    it('submits on the same row, never a second one', async () => {
      const ctx = setup()
      const id = await downloaded(ctx)

      const result = await ctx.service.continuePrepared(id)

      expect(result.kind).toBe('submitted')
      expect(ctx.jobs.insertCalls).toBe(1)
      expect(ctx.jobs.only()).toMatchObject({
        id,
        status: 'submitted',
        requestMessageId: 'm1',
        body: { prompt: 'make it snow', video_url: DOWNLOADED.url },
        inputs: [DOWNLOADED],
        estimatedCostUsd: 0.1,
        muapiRequestId: 'req-1',
      })
      expect(ctx.submit).toHaveBeenCalledWith(VIDEO_EDIT.endpoint, {
        prompt: 'make it snow',
        video_url: DOWNLOADED.url,
      })
    })

    it('prices with the length readied for the downloaded video', async () => {
      const ctx = setup()
      ctx.resolver.ready.mockImplementation(async inputs =>
        inputs.map(input => ({ ...input, durationSec: 6 })),
      )
      const id = await downloaded(ctx)

      await ctx.service.continuePrepared(id)

      expect(ctx.guard.price).toHaveBeenCalledWith(
        VIDEO_EDIT.name,
        expect.anything(),
        { sourceVideoSec: 6, maxDuration: 8 },
      )
    })

    it('asks first when the price calls for it', async () => {
      const ctx = setup()
      pricey(ctx.guard, 1.5)
      const id = await downloaded(ctx)

      await expect(ctx.service.continuePrepared(id)).resolves.toMatchObject({
        kind: 'needs_confirmation',
        costUsd: 1.5,
        job: { id, status: 'awaiting_confirmation' },
      })
      expect(ctx.jobs.insertCalls).toBe(1)
      expect(ctx.submit).not.toHaveBeenCalled()

      // and the yes runs the stored body
      await expect(ctx.service.confirm(id, USER)).resolves.toMatchObject({
        kind: 'submitted',
      })
    })

    it('returns the guard refusal and the failed estimate', async () => {
      const ctx = setup()
      const id = await downloaded(ctx)
      ctx.guard.config.dailyCapUsd = 0

      await expect(ctx.service.continuePrepared(id)).resolves.toMatchObject({
        kind: 'refused',
        reason: 'daily_cap',
      })

      ctx.guard.config.price = new Error('boom')
      await expect(ctx.service.continuePrepared(id)).resolves.toMatchObject({
        kind: 'refused',
        reason: 'estimate_failed',
      })
      expect(ctx.submit).not.toHaveBeenCalled()
    })

    it('returns incapable when the model cannot take the video', async () => {
      const ctx = setup()
      const id = await downloaded(ctx, { model: IMAGE_ONLY_VIDEO.name })

      await expect(ctx.service.continuePrepared(id)).resolves.toMatchObject({
        kind: 'incapable',
      })
    })

    it('returns invalid when the stored values do not build a body', async () => {
      const ctx = setup()
      const id = await downloaded(ctx, { values: {} })

      await expect(ctx.service.continuePrepared(id)).resolves.toMatchObject({
        kind: 'invalid',
      })
    })

    it('returns the error of an input that cannot be readied', async () => {
      const ctx = setup()
      const id = await downloaded(ctx)
      ctx.resolver.ready.mockRejectedValue(new InputError('gone'))

      await expect(ctx.service.continuePrepared(id)).resolves.toEqual({
        kind: 'error',
        message: 'gone',
      })
    })

    it('returns an error for a failed submit, with the row failed', async () => {
      const ctx = setup()
      const id = await downloaded(ctx)
      ctx.submit.mockRejectedValue(new MuapiError('bad input', { status: 400 }))

      await expect(ctx.service.continuePrepared(id)).resolves.toMatchObject({
        kind: 'error',
      })
      expect(ctx.jobs.only()).toMatchObject({ id, status: 'failed' })
    })

    it('refuses a row that was cancelled, before or during pricing', async () => {
      const ctx = setup()
      const id = await downloaded(ctx)
      ctx.guard.price.mockImplementationOnce(async () => {
        await ctx.service.cancel(id, USER)
        return { costUsd: 0.1, lengthUnknown: false }
      })

      await expect(ctx.service.continuePrepared(id)).resolves.toMatchObject({
        kind: 'refused',
        reason: NOT_PREPARING,
      })
      await expect(ctx.service.continuePrepared(id)).resolves.toMatchObject({
        kind: 'refused',
        reason: NOT_PREPARING,
      })
      expect(ctx.jobs.only().status).toBe('cancelled')
      expect(ctx.submit).not.toHaveBeenCalled()
    })
  })
})
