import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { Client } from 'discord.js'

import { GenerationController } from 'src/api/generation.controller'
import type { CatalogModel } from 'src/generation/catalog/muapi-catalog.service'
import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { JOB_STATUSES, JobStatus } from 'src/generation/generation.types'
import {
  GenerationInputResolver,
  InputError,
} from 'src/generation/inputs/generation-input-resolver.service'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import { GenerationPollerService } from 'src/generation/poller/generation-poller.service'
import { GenerationService } from 'src/generation/service/generation.service'
import {
  DEFAULT_GENERATION_SETTINGS,
  GenerationSettingsError,
  GenerationSettingsService,
} from 'src/generation/settings/generation-settings.service'

interface Options {
  configured?: boolean
  sandbox?: boolean
  enabled?: boolean
  catalog?: () => Promise<unknown[]>
  running?: boolean
  active?: number
}

function build(options: Options = {}) {
  const client = {
    configured: options.configured ?? true,
    sandbox: options.sandbox ?? true,
  }
  const catalog = {
    list: jest.fn(options.catalog ?? (async () => [{}, {}, {}])),
  }
  const jobs = { countActive: jest.fn(async () => options.active ?? 0) }
  const settings = {
    get: jest.fn(async () => ({ enabled: options.enabled ?? false })),
  }
  const poller = { running: options.running ?? false }

  const controller = new GenerationController(
    client as MuapiClient,
    catalog as unknown as MuapiCatalogService,
    jobs as unknown as GenerationJobsRepository,
    settings as unknown as GenerationSettingsService,
    poller as GenerationPollerService,
    {} as GenerationService,
    {} as Client,
    {} as GenerationInputResolver,
  )

  return { controller, catalog, jobs }
}

describe('GenerationController', () => {
  describe('GET /generation/health', () => {
    it('reports a configured live client with a loaded catalog', async () => {
      const { controller, catalog, jobs } = build({
        configured: true,
        sandbox: false,
        enabled: true,
        running: true,
        active: 2,
        catalog: async () =>
          new Array<CatalogModel>(5).fill({} as CatalogModel),
      })

      await expect(controller.health()).resolves.toEqual({
        configured: true,
        sandbox: false,
        enabled: true,
        catalogModels: 5,
        pollerRunning: true,
        activeJobs: 2,
      })
      expect(catalog.list).toHaveBeenCalledTimes(1)
      expect(jobs.countActive).toHaveBeenCalledWith()
    })

    it('reports a sandbox key', async () => {
      const { controller } = build({ sandbox: true })

      expect(await controller.health()).toMatchObject({
        configured: true,
        sandbox: true,
      })
    })

    it('reports a client without a key', async () => {
      const { controller } = build({ configured: false })

      expect(await controller.health()).toMatchObject({
        configured: false,
        enabled: false,
        pollerRunning: false,
      })
    })

    it('returns 0 models, and does not throw, when MuAPI is unreachable', async () => {
      const { controller } = build({
        catalog: async () => {
          throw new MuapiError('connect ECONNREFUSED', { status: 0 })
        },
        active: 1,
      })

      await expect(controller.health()).resolves.toMatchObject({
        catalogModels: 0,
        activeJobs: 1,
      })
    })

    it('returns 0 models when the catalog fails with a plain error', async () => {
      const { controller } = build({
        catalog: async () => {
          throw new Error('boom')
        },
      })

      expect((await controller.health()).catalogModels).toBe(0)
    })

    it('never includes a key', async () => {
      const { controller } = build()

      expect(Object.keys(await controller.health()).sort()).toEqual([
        'activeJobs',
        'catalogModels',
        'configured',
        'enabled',
        'pollerRunning',
        'sandbox',
      ])
    })
  })
})

const MODELS = [
  { name: 'z-image-turbo', taskType: 'text-to-image', costUsd: 0.0025 },
  { name: 'pricey-image', taskType: 'text-to-image', costUsd: 0.2 },
  { name: 'alpha-image', taskType: 'text-to-image', costUsd: 0.2 },
  { name: 'wan2.2-5b-fast-t2v', taskType: 'text-to-video', costUsd: 0.1 },
].map(model => ({
  ...model,
  job: model.taskType,
  family: 'fam',
  dynamicPricing: false,
  description: 'not for the page',
  endpoint: model.name,
})) as unknown as CatalogModel[]

function byStatus(
  counts: Partial<Record<JobStatus, number>> = {},
): Record<JobStatus, number> {
  return {
    ...(Object.fromEntries(JOB_STATUSES.map(s => [s, 0])) as Record<
      JobStatus,
      number
    >),
    ...counts,
  }
}

function job(overrides: Partial<GenerationJob> = {}): GenerationJob {
  return {
    id: 'gen_1',
    userId: 'u1',
    userName: 'stored',
    guildId: 'g1',
    channelId: 'c1',
    requestMessageId: null,
    status: 'submitted',
    taskType: 'text-to-image',
    model: 'z-image-turbo',
    endpoint: 'z-image-turbo',
    body: { prompt: 'a cat' },
    inputs: [],
    promptSummary: 'a cat',
    estimatedCostUsd: 0.0025,
    costNote: null,
    muapiRequestId: 'req',
    outputs: [],
    error: null,
    deliveryMessageId: null,
    chainId: null,
    stepIndex: 0,
    nextPollAt: null,
    pollCount: 0,
    deliveryAttempts: 0,
    createdAt: new Date('2026-12-22T10:00:00.000Z'),
    updatedAt: new Date('2026-12-22T10:00:00.000Z'),
    submittedAt: null,
    completedAt: null,
    ...overrides,
  }
}

describe('GenerationController admin routes', () => {
  const owner = '111111111111111111'
  const updatedAt = new Date('2026-12-22T09:00:00.000Z')
  const client = { sandbox: true, getBalance: jest.fn() }
  const catalog = { list: jest.fn(), get: jest.fn() }
  const jobs = {
    list: jest.fn(),
    findById: jest.fn(),
    listChain: jest.fn(),
    countActive: jest.fn(),
    countByStatus: jest.fn(),
    spentSinceByUser: jest.fn(),
    chargedSince: jest.fn(),
  }
  const settings = {
    get: jest.fn(),
    update: jest.fn(),
    ownerUserIds: jest.fn(),
    isOwner: jest.fn(),
    updatedAt: jest.fn(),
  }
  const generation = { cancel: jest.fn() }
  const inputs = { currentUrl: jest.fn() }
  const discord = {
    guilds: {
      cache: {
        first: () => ({
          members: { cache: new Map([['u1', { displayName: 'Ada' }]]) },
        }),
      },
    },
    users: { cache: new Map() },
    channels: { cache: new Map([['c1', { name: 'art' }]]) },
  }

  let app: INestApplication
  let base: string

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/generation${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const get = (path: string) => send('GET', path)
  const put = (body: unknown) => send('PUT', '/settings', body)

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [GenerationController],
      providers: [
        { provide: MuapiClient, useValue: client },
        { provide: MuapiCatalogService, useValue: catalog },
        { provide: GenerationJobsRepository, useValue: jobs },
        { provide: GenerationSettingsService, useValue: settings },
        { provide: GenerationPollerService, useValue: {} },
        { provide: GenerationService, useValue: generation },
        { provide: Client, useValue: discord },
        { provide: GenerationInputResolver, useValue: inputs },
      ],
    }).compile()
    app = module.createNestApplication({ logger: false })
    await app.init()
    await app.listen(0, '127.0.0.1')
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1')
  })

  afterAll(async () => {
    await app.close()
  })

  beforeEach(() => {
    jest.resetAllMocks()
    settings.get.mockResolvedValue(DEFAULT_GENERATION_SETTINGS)
    settings.updatedAt.mockResolvedValue(updatedAt)
    settings.ownerUserIds.mockReturnValue([owner])
    catalog.list.mockResolvedValue(MODELS)
    catalog.get.mockImplementation(
      async (name: string) =>
        MODELS.find(m => m.name.toLowerCase() === name.toLowerCase()) ?? null,
    )
    client.getBalance.mockResolvedValue({ balanceUsd: 12.5 })
    jobs.countActive.mockResolvedValue(2)
    jobs.spentSinceByUser.mockResolvedValue([])
    jobs.chargedSince.mockResolvedValue([])
    jobs.countByStatus.mockResolvedValue(byStatus())
    jobs.list.mockResolvedValue([])
  })

  describe('GET /generation/jobs/:id/inputs/:ref', () => {
    const input = { ref: 'A1', kind: 'image', source: 'attachment' } as const
    const open = (ref: string) =>
      fetch(`${base}/generation/jobs/gen_1/inputs/${ref}`, {
        redirect: 'manual',
      })

    beforeEach(() => {
      jobs.findById.mockResolvedValue(job({ inputs: [input] }))
    })

    it('redirects to a link that works now', async () => {
      inputs.currentUrl.mockResolvedValue('https://cdn.example/in.png?fresh')

      const res = await open('A1')

      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe(
        'https://cdn.example/in.png?fresh',
      )
      expect(inputs.currentUrl).toHaveBeenCalledWith(input)
    })

    it('is not found for an input the job does not have', async () => {
      expect((await open('A2')).status).toBe(404)
      expect(inputs.currentUrl).not.toHaveBeenCalled()
    })

    it('is not found when there is no file', async () => {
      inputs.currentUrl.mockResolvedValue(null)

      expect((await open('A1')).status).toBe(404)
    })

    it('is not found when the attachment is gone', async () => {
      inputs.currentUrl.mockRejectedValue(new InputError('gone'))

      expect((await open('A1')).status).toBe(404)
    })
  })

  describe('GET /generation/settings', () => {
    it('returns the settings with the owners and the save time', async () => {
      const res = await get('/settings')

      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        ...DEFAULT_GENERATION_SETTINGS,
        ownerUserIds: [owner],
        updatedAt: updatedAt.toISOString(),
      })
    })
  })

  describe('PUT /generation/settings', () => {
    it('saves a patch without looking at the catalog', async () => {
      const res = await put({ dailyCapUsd: 5 })

      expect(res.status).toBe(200)
      expect(settings.update).toHaveBeenCalledWith({ dailyCapUsd: 5 })
      expect(res.body).toMatchObject({ ownerUserIds: [owner] })
      expect(catalog.get).not.toHaveBeenCalled()
    })

    it('saves a default model under the catalog spelling', async () => {
      const res = await put({
        defaultModels: { 'text-to-image': 'Pricey-Image' },
      })

      expect(res.status).toBe(200)
      expect(settings.update).toHaveBeenCalledWith({
        defaultModels: { 'text-to-image': 'pricey-image' },
      })
    })

    it('does not look up unchanged defaults, so a save works with MuAPI down', async () => {
      catalog.get.mockRejectedValue(new Error('down'))

      const res = await put({
        enabled: false,
        defaultModels: DEFAULT_GENERATION_SETTINGS.defaultModels,
      })

      expect(res.status).toBe(200)
      expect(catalog.get).not.toHaveBeenCalled()
    })

    it('rejects an unknown default model', async () => {
      const res = await put({ defaultModels: { 'text-to-image': 'nope' } })

      expect(res.status).toBe(400)
      expect(res.body.issues).toEqual([
        {
          path: 'defaultModels.text-to-image',
          message: 'Unknown model "nope"',
        },
      ])
      expect(settings.update).not.toHaveBeenCalled()
    })

    it('rejects a default model of another task type', async () => {
      const res = await put({
        defaultModels: { 'text-to-image': 'wan2.2-5b-fast-t2v' },
      })

      expect(res.status).toBe(400)
      expect(res.body.issues).toEqual([
        {
          path: 'defaultModels.text-to-image',
          message: '"wan2.2-5b-fast-t2v" is a text-to-video model',
        },
      ])
      expect(settings.update).not.toHaveBeenCalled()
    })

    it('answers 502 when a new default cannot be checked', async () => {
      catalog.get.mockRejectedValue(new Error('down'))

      const res = await put({
        defaultModels: { 'text-to-image': 'pricey-image' },
      })

      expect(res.status).toBe(502)
      expect(settings.update).not.toHaveBeenCalled()
    })

    it.each([
      [{ dailyCapUsd: -1 }, 'dailyCapUsd'],
      [{ maxConcurrentTotal: 1.5 }, 'maxConcurrentTotal'],
      [{ allowedUserIds: ['abc'] }, 'allowedUserIds.0'],
      [{ ownerUserIds: [] }, ''],
    ])('rejects the body %j', async (body, path) => {
      const res = await put(body)

      expect(res.status).toBe(400)
      expect(res.body.issues[0].path).toBe(path)
      expect(settings.update).not.toHaveBeenCalled()
    })

    it("maps the service's issues to 400", async () => {
      const issues = [{ path: 'autoRunMaxUsd', message: 'Too big' }]
      settings.update.mockRejectedValue(new GenerationSettingsError(issues))

      const res = await put({ autoRunMaxUsd: 1 })

      expect(res.status).toBe(400)
      expect(res.body.issues).toEqual(issues)
    })

    it('does not turn another failure into a 400', async () => {
      settings.update.mockRejectedValue(new Error('db down'))

      expect((await put({ autoRunMaxUsd: 1 })).status).toBe(500)
    })
  })

  describe('GET /generation/models', () => {
    it('lists cheapest first, with only the page fields', async () => {
      const res = await get('/models?taskType=text-to-image')

      expect(res.status).toBe(200)
      expect(catalog.list).toHaveBeenCalledWith({ taskType: 'text-to-image' })
      expect(res.body.map((m: { name: string }) => m.name)).toEqual([
        'z-image-turbo',
        'wan2.2-5b-fast-t2v',
        'alpha-image',
        'pricey-image',
      ])
      expect(res.body[0]).toEqual({
        name: 'z-image-turbo',
        family: 'fam',
        costUsd: 0.0025,
        dynamicPricing: false,
      })
    })

    it('lists every task type when none is given', async () => {
      expect((await get('/models')).status).toBe(200)
      expect(catalog.list).toHaveBeenCalledWith({ taskType: undefined })
    })

    it('rejects an unknown task type', async () => {
      expect((await get('/models?taskType=text-to-song')).status).toBe(400)
      expect(catalog.list).not.toHaveBeenCalled()
    })

    it('answers 502 when the catalog cannot be loaded', async () => {
      catalog.list.mockRejectedValue(new Error('down'))

      expect((await get('/models')).status).toBe(502)
    })
  })

  describe('GET /generation/summary', () => {
    it("reports the balance, active jobs and each user's spend", async () => {
      jobs.spentSinceByUser.mockResolvedValue([
        { userId: 'u1', userName: 'stored', spentUsd: 3.5 },
        { userId: 'u2', userName: 'gone', spentUsd: 1 },
        { userId: 'u3', userName: '', spentUsd: 0.5 },
      ])
      const before = Date.now()

      const res = await get('/summary')

      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        sandbox: true,
        balanceUsd: 12.5,
        activeJobs: 2,
        spend: [
          {
            userId: 'u1',
            userName: 'Ada',
            spentUsd: 3.5,
            capUsd: 10,
            roomAt: null,
          },
          {
            userId: 'u2',
            userName: 'gone',
            spentUsd: 1,
            capUsd: 10,
            roomAt: null,
          },
          {
            userId: 'u3',
            userName: 'u3',
            spentUsd: 0.5,
            capUsd: 10,
            roomAt: null,
          },
        ],
      })
      const since: Date = jobs.spentSinceByUser.mock.calls[0][0]
      const day = 24 * 60 * 60 * 1000
      expect(since.getTime()).toBeGreaterThanOrEqual(before - day)
      expect(since.getTime()).toBeLessThanOrEqual(Date.now() - day)
    })

    it('gives an owner no cap and no time of next room', async () => {
      settings.isOwner.mockImplementation((id: string) => id === 'u1')
      jobs.spentSinceByUser.mockResolvedValue([
        { userId: 'u1', userName: 'stored', spentUsd: 50 },
      ])

      const res = await get('/summary')

      expect(res.body.spend).toEqual([
        {
          userId: 'u1',
          userName: 'Ada',
          spentUsd: 50,
          capUsd: null,
          roomAt: null,
        },
      ])
      expect(jobs.chargedSince).not.toHaveBeenCalled()
    })

    it('says when a person at the cap next has room', async () => {
      jobs.spentSinceByUser.mockResolvedValue([
        { userId: 'u1', userName: 'stored', spentUsd: 10 },
        { userId: 'u2', userName: 'gone', spentUsd: 9.99 },
      ])
      jobs.chargedSince.mockResolvedValue([
        { createdAt: new Date('2026-12-22T03:10:00.000Z'), costUsd: 2 },
        { createdAt: new Date('2026-12-22T09:00:00.000Z'), costUsd: 8 },
      ])

      const res = await get('/summary')

      expect(res.body.spend).toEqual([
        expect.objectContaining({
          userId: 'u1',
          roomAt: '2026-12-23T03:10:00.000Z',
        }),
        expect.objectContaining({ userId: 'u2', roomAt: null }),
      ])
      expect(jobs.chargedSince).toHaveBeenCalledTimes(1)
      expect(jobs.chargedSince).toHaveBeenCalledWith(
        'u1',
        jobs.spentSinceByUser.mock.calls[0][0],
      )
    })

    it('does not read the rows of anyone below the cap', async () => {
      jobs.spentSinceByUser.mockResolvedValue([
        { userId: 'u1', userName: 'stored', spentUsd: 9.9999 },
      ])

      const res = await get('/summary')

      expect(res.body.spend[0].roomAt).toBeNull()
      expect(jobs.chargedSince).not.toHaveBeenCalled()
    })

    it('reports a null balance when MuAPI does not answer', async () => {
      client.getBalance.mockRejectedValue(
        new MuapiError('timed out', { status: 0 }),
      )

      const res = await get('/summary')

      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ balanceUsd: null, activeJobs: 2 })
    })
  })

  describe('GET /generation/jobs', () => {
    const at = (hour: number) =>
      new Date(`2026-12-22T${String(hour).padStart(2, '0')}:00:00.000Z`)

    /** Everyone's counts, or u1's when asked for one user. */
    const countFor = async (userId?: string) =>
      userId
        ? byStatus({ completed: 4, failed: 1 })
        : byStatus({ completed: 36, failed: 3, submitted: 8 })

    it.each([
      [
        'no filter',
        '',
        { total: 47, matching: 47 },
        { completed: 36, failed: 3, submitted: 8 },
        [[undefined]],
      ],
      [
        'a status',
        'status=failed',
        { total: 47, matching: 3 },
        { completed: 36, failed: 3, submitted: 8 },
        [[undefined]],
      ],
      [
        'a user',
        'userId=u1',
        { total: 47, matching: 5 },
        { completed: 4, failed: 1 },
        [['u1'], []],
      ],
      [
        'a status and a user',
        'status=failed&userId=u1',
        { total: 47, matching: 1 },
        { completed: 4, failed: 1 },
        [['u1'], []],
      ],
    ] as const)('counts with %s', async (_, query, counts, per, calls) => {
      jobs.countByStatus.mockImplementation(countFor)

      const res = await get(`/jobs?${query}`)

      expect(res.body.counts).toEqual({ ...counts, byStatus: byStatus(per) })
      expect(jobs.countByStatus.mock.calls).toEqual(calls)
    })

    it('gives the same counts on a later page', async () => {
      jobs.countByStatus.mockImplementation(countFor)

      const first = await get('/jobs?status=failed')
      const later = await get(
        '/jobs?status=failed&cursor=2026-12-22T10:00:00.000Z',
      )

      expect(later.body.counts).toEqual(first.body.counts)
    })

    it('asks for 30 jobs by default and ends without a cursor', async () => {
      jobs.list.mockResolvedValue([job()])

      const res = await get('/jobs')

      expect(res.status).toBe(200)
      expect(jobs.list).toHaveBeenCalledWith({ limit: 31 })
      expect(res.body.nextCursor).toBeNull()
      expect(res.body.jobs).toEqual([
        expect.objectContaining({
          id: 'gen_1',
          userName: 'Ada',
          channelName: 'art',
        }),
      ])
    })

    it('passes the filters on', async () => {
      await get(
        '/jobs?status=completed&userId=u1&limit=100&cursor=2026-12-22T10:00:00.000Z',
      )

      expect(jobs.list).toHaveBeenCalledWith({
        status: 'completed',
        userId: 'u1',
        limit: 101,
        cursor: at(10),
      })
    })

    it('ignores empty filters', async () => {
      expect((await get('/jobs?status=&userId=&cursor=')).status).toBe(200)
      expect(jobs.list).toHaveBeenCalledWith({ limit: 31 })
    })

    it('gives a cursor only while an older job exists', async () => {
      jobs.list.mockResolvedValue([
        job({ id: 'a', createdAt: at(12) }),
        job({ id: 'b', createdAt: at(11) }),
        job({ id: 'c', createdAt: at(10) }),
      ])

      const more = await get('/jobs?limit=2')

      expect(more.body.jobs.map((j: { id: string }) => j.id)).toEqual([
        'a',
        'b',
      ])
      expect(more.body.nextCursor).toBe(at(11).toISOString())
      expect((await get('/jobs?limit=3')).body.nextCursor).toBeNull()
    })

    it.each([
      'status=done',
      'limit=0',
      'limit=101',
      'limit=1.5',
      'limit=many',
      'cursor=yesterday',
    ])('rejects %s', async query => {
      expect((await get(`/jobs?${query}`)).status).toBe(400)
      expect(jobs.list).not.toHaveBeenCalled()
    })
  })

  describe('GET /generation/jobs/:id', () => {
    it('returns a single job without a chain', async () => {
      jobs.findById.mockResolvedValue(job())

      const res = await get('/jobs/gen_1')

      expect(res.status).toBe(200)
      expect(res.body.id).toBe('gen_1')
      expect(res.body).not.toHaveProperty('chain')
      expect(jobs.listChain).not.toHaveBeenCalled()
    })

    it('returns every step of a chain', async () => {
      const first = job({ id: 'gen_1', chainId: 'ch' })
      const second = job({
        id: 'gen_2',
        chainId: 'ch',
        stepIndex: 1,
        status: 'waiting',
      })
      jobs.findById.mockResolvedValue(second)
      jobs.listChain.mockResolvedValue([first, second])

      const res = await get('/jobs/gen_2')

      expect(jobs.listChain).toHaveBeenCalledWith('ch')
      expect(res.body.chain).toEqual([
        expect.objectContaining({ id: 'gen_1', stepIndex: 0 }),
        expect.objectContaining({ id: 'gen_2', stepIndex: 1 }),
      ])
    })

    it('answers 404 for an unknown id', async () => {
      jobs.findById.mockResolvedValue(null)

      expect((await get('/jobs/nope')).status).toBe(404)
    })
  })

  describe('POST /generation/jobs/:id/cancel', () => {
    const cancel = () => send('POST', '/jobs/gen_1/cancel')

    it.each([
      'awaiting_confirmation',
      'preparing',
      'waiting',
      'submitted',
    ] as const)("cancels a %s job as the job's user", async status => {
      jobs.findById.mockResolvedValue(job({ status }))
      generation.cancel.mockResolvedValue(job({ status: 'cancelled' }))

      const res = await cancel()

      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({
        status: 'cancelled',
        cancellable: false,
      })
      expect(generation.cancel).toHaveBeenCalledWith('gen_1', 'u1')
    })

    it.each([
      'delivering',
      'completed',
      'failed',
      'cancelled',
      'expired',
    ] as const)('answers 409 for a %s job', async status => {
      jobs.findById.mockResolvedValue(job({ status }))

      expect((await cancel()).status).toBe(409)
      expect(generation.cancel).not.toHaveBeenCalled()
    })

    it('answers 409 when the job moved on before the cancel', async () => {
      jobs.findById.mockResolvedValue(job())
      generation.cancel.mockResolvedValue(null)

      expect((await cancel()).status).toBe(409)
    })

    it('answers 404 for an unknown id', async () => {
      jobs.findById.mockResolvedValue(null)

      expect((await cancel()).status).toBe(404)
      expect(generation.cancel).not.toHaveBeenCalled()
    })
  })
})
