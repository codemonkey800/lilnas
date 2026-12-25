/**
 * The real service, guard, catalog, delivery and poller over fakes of the
 * database, MuAPI, Discord and MinIO, for the tests of chained requests. A
 * test that uses it mocks `nanoid` to count, so that ids differ.
 */
import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { GenerationDeliveryService } from 'src/generation/delivery/generation-delivery.service'
import {
  CHARGED_STATUSES,
  GenerationInput,
  JobStatus,
} from 'src/generation/generation.types'
import { GenerationGuardService } from 'src/generation/guard/generation-guard.service'
import {
  GenerationJob,
  NewGenerationJob,
} from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import {
  MuapiModelDetail,
  MuapiResult,
} from 'src/generation/muapi/muapi.schemas'
import { GenerationPollerService } from 'src/generation/poller/generation-poller.service'
import {
  GenerationDraft,
  GenerationService,
} from 'src/generation/service/generation.service'
import type { Notice } from 'src/generation/voice/generation-voice.service'

export const USER = '111111111111111111'
export const CHANNEL = 'c1'
export const NOW = new Date('2026-12-15T12:00:00Z')
export const STORAGE = 'https://storage.lilnas.io'

function model(
  name: string,
  category: string,
  properties: Record<string, Record<string, unknown>>,
  required: string[],
): MuapiModelDetail {
  return {
    name,
    description: '',
    category,
    family: name,
    costUsd: 0.01,
    dynamicPricing: false,
    endpoint: `/api/v1/${name}`,
    inputFields: Object.keys(properties),
    requiredFields: required,
    enabled: true,
    comingSoon: false,
    properties,
    required,
  }
}

const PROMPT = { type: 'string' }

export const MODELS: Record<string, MuapiModelDetail> = Object.fromEntries(
  [
    model('img', 'Text to Image', { prompt: PROMPT }, ['prompt']),
    model(
      'edit',
      'Image to Image',
      { prompt: PROMPT, image_url: { type: 'string', field: 'image' } },
      ['prompt', 'image_url'],
    ),
    model(
      'anim',
      'Image to Video',
      {
        prompt: PROMPT,
        image_url: { type: 'string', field: 'image' },
        duration: { type: 'integer', minValue: 1, maxValue: 10, default: 5 },
      },
      ['prompt', 'image_url'],
    ),
    // billed per second, and its own output has no set length
    model(
      'restyle',
      'Video to Video',
      { prompt: PROMPT, video_url: { type: 'string', field: 'video' } },
      ['prompt', 'video_url'],
    ),
  ].map(detail => [detail.name, detail]),
)

/**
 * Puts what is in an image into a video. Not in {@link MODELS}: a test that
 * needs it adds it, so it is not offered as an alternative everywhere else.
 */
export const SWAP_MODEL = model(
  'swap',
  'Video to Video',
  {
    prompt: PROMPT,
    video_url: { type: 'string', field: 'video' },
    image_url: { type: 'string', field: 'image' },
  },
  ['prompt', 'video_url', 'image_url'],
)

/** The rows of `generation_jobs`, in memory. */
export class FakeJobs {
  rows = new Map<string, GenerationJob>()

  private add(row: NewGenerationJob): GenerationJob {
    const created: GenerationJob = {
      requestMessageId: null,
      body: null,
      inputs: [],
      promptSummary: '',
      estimatedCostUsd: null,
      costNote: null,
      muapiRequestId: null,
      outputs: [],
      error: null,
      deliveryMessageId: null,
      chainId: null,
      stepIndex: 0,
      nextPollAt: null,
      pollCount: 0,
      deliveryAttempts: 0,
      updatedAt: NOW,
      submittedAt: null,
      completedAt: null,
      createdAt: NOW,
      ...(row as Partial<GenerationJob>),
    } as GenerationJob
    this.rows.set(created.id, created)
    return { ...created }
  }

  all(): GenerationJob[] {
    return [...this.rows.values()]
      .sort((a, b) => a.stepIndex - b.stepIndex)
      .map(row => ({ ...row }))
  }

  statuses(): JobStatus[] {
    return this.all().map(row => row.status)
  }

  insert = jest.fn(async (row: NewGenerationJob) => this.add(row))

  insertMany = jest.fn(async (rows: NewGenerationJob[]) =>
    rows.map(row => this.add(row)),
  )

  findById = jest.fn(async (id: string) => {
    const row = this.rows.get(id)
    return row ? { ...row } : null
  })

  listChain = jest.fn(async (chainId: string) =>
    this.all().filter(row => row.chainId === chainId),
  )

  update = jest.fn(async (id: string, patch: Partial<NewGenerationJob>) => {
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
      const row = this.rows.get(id)
      const allowed = Array.isArray(from) ? from : [from]
      if (!row || !allowed.includes(row.status)) return null
      Object.assign(row, patch)
      return { ...row }
    },
  )

  countActive = jest.fn(
    async () =>
      this.all().filter(row =>
        ['preparing', 'waiting', 'submitted', 'delivering'].includes(
          row.status,
        ),
      ).length,
  )

  spentSince = jest.fn(async () =>
    this.all()
      .filter(
        row =>
          CHARGED_STATUSES.includes(row.status) ||
          (row.status === 'cancelled' && row.muapiRequestId !== null),
      )
      .reduce((sum, row) => sum + (row.estimatedCostUsd ?? 0), 0),
  )

  listDuePolls = jest.fn(async (now: Date) =>
    this.all().filter(
      row =>
        row.status === 'submitted' &&
        row.nextPollAt !== null &&
        row.nextPollAt <= now,
    ),
  )

  listByStatus = jest.fn(async (statuses: JobStatus[]) =>
    this.all().filter(row => statuses.includes(row.status)),
  )

  expireStaleConfirmations = jest.fn(async () => 0)
}

export interface Post {
  content: string
  files?: unknown[]
  allowedMentions: { users: string[] }
}

export function chainHarness(extraModels: MuapiModelDetail[] = []) {
  const catalogue: Record<string, MuapiModelDetail> = {
    ...MODELS,
    ...Object.fromEntries(extraModels.map(detail => [detail.name, detail])),
  }
  const jobs = new FakeJobs()
  const settings = {
    enabled: true,
    autoRunMaxUsd: 1,
    dailyCapUsd: 10,
    maxConcurrentPerUser: 2,
    maxConcurrentTotal: 4,
    defaultModels: {
      'text-to-image': 'img',
      'image-to-image': 'edit',
      'text-to-video': 'none',
      'image-to-video': 'anim',
      'video-to-video': 'restyle',
    },
  }
  const settingsService = {
    get: jest.fn(async () => settings),
    isAllowed: jest.fn(async () => true),
    isOwner: jest.fn(() => false),
  }

  const prices: Record<string, number> = {
    img: 0.01,
    edit: 0.02,
    anim: 0.2,
    restyle: 0,
    swap: 0.5,
  }
  let requests = 0
  const results = new Map<string, MuapiResult>()
  const muapi = {
    configured: true,
    listModels: jest.fn(async () => Object.values(catalogue)),
    getModel: jest.fn(async (name: string) => catalogue[name]),
    estimateCost: jest.fn(
      async (name: string, body: Record<string, unknown>) => ({
        costUsd:
          name === 'restyle' ? Number(body.duration ?? 5) * 0.01 : prices[name],
      }),
    ),
    submit: jest.fn(
      async (endpoint: string, body: Record<string, unknown>) => ({
        requestId: `req-${++requests}`,
        status: 'processing',
        endpoint,
        body,
      }),
    ),
    getResult: jest.fn(
      async (id: string): Promise<MuapiResult> =>
        results.get(id) ?? {
          id,
          status: 'processing',
          outputs: [],
          error: null,
          raw: {},
        },
    ),
  }

  /** What MuAPI says about the request the next time it is polled. */
  const finish = (requestId: string, result: Partial<MuapiResult>) =>
    results.set(requestId, {
      id: requestId,
      status: 'completed',
      outputs: [`https://cdn.muapi.ai/outputs/${requestId}.png`],
      error: null,
      raw: {},
      ...result,
    })

  const posts: Post[] = []
  const channel = {
    isSendable: () => true,
    send: jest.fn(async (post: Post) => {
      posts.push(post)
      return { id: `msg-${posts.length}` }
    }),
  }
  const discord = {
    isReady: () => true,
    channels: { fetch: jest.fn(async () => channel) },
    users: {
      fetch: jest.fn(async () => ({ username: 'alice', globalName: 'Alice' })),
    },
  }
  const notices: Notice[] = []
  const thread: string[] = []
  const orchestration = {
    whenIdle: jest.fn(async () => undefined),
    appendToThread: jest.fn(
      async (args: { messages: { content: unknown }[] }) => {
        thread.push(...args.messages.map(message => String(message.content)))
      },
    ),
  }
  const voice = {
    voice: jest.fn(async (_channelId: string, notice: Notice) => {
      notices.push(notice)
      const text = notice.tail ? `${notice.text}\n${notice.tail}` : notice.text
      return { thread: text, discord: text }
    }),
  }
  const minio = {
    fPutObject: jest.fn(async () => ({})),
    fGetObject: jest.fn(async () => undefined),
  }
  const resolver = {
    ready: jest.fn(async (inputs: GenerationInput[]) => inputs),
  }

  const catalog = new MuapiCatalogService(muapi as unknown as MuapiClient)
  const guard = new GenerationGuardService(
    muapi as unknown as MuapiClient,
    jobs as never,
    settingsService as never,
    { now: () => NOW.getTime() },
  )
  const service = new GenerationService(
    muapi as never,
    catalog,
    guard,
    jobs as never,
    resolver as never,
    { now: () => NOW.getTime() },
  )
  const delivery = new GenerationDeliveryService(
    jobs as never,
    discord as never,
    orchestration as never,
    voice as never,
    minio as never,
    service,
  )
  const deliver = jest.spyOn(delivery, 'deliver')
  const poller = new GenerationPollerService(
    jobs as never,
    muapi as never,
    delivery,
    discord as never,
  )

  /** One poll of every submitted job, then waits out the deliveries. */
  const tick = async (now: Date = NOW) => {
    await poller.tick(now)
    // on the deliveries themselves, not in turns: one writes real temp files,
    // which a busy machine takes many turns over. The clock only bounds a
    // delivery that never settles.
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled(deliver.mock.results.map(result => result.value)),
      new Promise(resolve => {
        timer = setTimeout(resolve, 3000)
      }),
    ])
    clearTimeout(timer)
    await new Promise(resolve => setImmediate(resolve))
  }

  return {
    jobs,
    settings,
    settingsService,
    muapi,
    catalog,
    guard,
    service,
    delivery,
    discord,
    channel,
    resolver,
    minio,
    posts,
    notices,
    thread,
    finish,
    tick,
  }
}

export type ChainHarness = ReturnType<typeof chainHarness>

export function draft(over: Partial<GenerationDraft> = {}): GenerationDraft {
  return {
    user: { userId: USER, username: 'alice' },
    guildId: 'g1',
    channelId: CHANNEL,
    requestMessageId: 'ask-1',
    taskType: 'text-to-image',
    model: 'img',
    values: { prompt: 'a knight' },
    inputs: [],
    promptSummary: 'a knight',
    ...over,
  }
}

/** The result of step `from` (1-based) as an input. */
export const stepInput = (
  from: number,
  kind: 'image' | 'video' = 'image',
): GenerationInput => ({
  ref: `S${from}`,
  kind,
  source: 'step',
  use: 'source',
})

export const animate = (from = 1) =>
  draft({
    taskType: 'image-to-video',
    model: 'anim',
    values: { prompt: 'it walks' },
    inputs: [stepInput(from)],
    promptSummary: 'it walks',
  })

export const restyle = (from: number) =>
  draft({
    taskType: 'video-to-video',
    model: 'restyle',
    values: { prompt: 'as a cartoon' },
    inputs: [stepInput(from, 'video')],
    promptSummary: 'as a cartoon',
  })

/** Answers every download with a small file of the type its URL names. */
export function fakeDownloads(): jest.Mock {
  return jest.fn(async (url: URL | string) => {
    const video = String(url).endsWith('.mp4')
    return new Response(Buffer.from('bytes'), {
      headers: { 'content-type': video ? 'video/mp4' : 'image/png' },
    })
  })
}
