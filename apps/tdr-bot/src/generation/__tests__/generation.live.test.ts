/**
 * End to end against the real boundaries: MuAPI (sandbox key, mock outputs, no
 * charge), Postgres, the production MinIO's `generations` bucket, the
 * download service (for the one video page link) and Nest's own classes. Only
 * Discord's channel and the LangGraph thread writer are fakes, and they record
 * what they were asked to do. The inputs it uploads, the outputs and the
 * download job's video are removed again; the download service keeps the job's
 * history row.
 *
 * Run it inside the tdr-dev container (see apps/tdr-bot/deploy.dev.yml):
 *
 *   docker exec lilnas-tdr-dev sh -c "cd /source/apps/tdr-bot && \
 *     MUAPI_LIVE=1 NODE_OPTIONS='--experimental-vm-modules --no-warnings=ExperimentalWarning' \
 *     pnpm exec jest --testMatch '**\/generation.live.test.ts' --runInBand"
 *
 * Skipped unless MUAPI_LIVE=1 and MUAPI_SANDBOX_API_KEY are set. It never
 * reads MUAPI_API_KEY: the client is built in sandbox mode with the sandbox key.
 *
 * The dev app's own poller also runs against the dev database and would
 * deliver (or fail) this test's rows, so the test works in a scratch database
 * that it creates, migrates with the repository's migrations and drops again.
 */
import type { BaseMessage } from '@langchain/core/messages'
import { DownloadClient } from '@lilnas/utils/download/client'
import { env } from '@lilnas/utils/env'
import { execFile } from 'child_process'
import type { Client as DiscordClient } from 'discord.js'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { mkdtemp, rm, stat } from 'fs/promises'
import type { Client as MinioClient } from 'minio'
import { tmpdir } from 'os'
import { join } from 'path'
import { Pool } from 'pg'
import { promisify } from 'util'

import { DrizzleService } from 'src/db/drizzle.service'
import { getPoolConfig } from 'src/db/pool-config'
import { generationJobs } from 'src/db/schema'
import { EnvKeys } from 'src/env'
import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { GenerationDeliveryService } from 'src/generation/delivery/generation-delivery.service'
import type { GenerationInput } from 'src/generation/generation.types'
import { GenerationGuardService } from 'src/generation/guard/generation-guard.service'
import { GenerationInputResolver } from 'src/generation/inputs/generation-input-resolver.service'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import { roundUsd } from 'src/generation/money'
import {
  MUAPI_DEFAULT_BASE_URL,
  MuapiClient,
} from 'src/generation/muapi/muapi.client'
import { GenerationPollerService } from 'src/generation/poller/generation-poller.service'
import { GenerationPrepareService } from 'src/generation/prepare/generation-prepare.service'
import { placeMedia } from 'src/generation/request/request-builder'
import {
  GenerationDraft,
  GenerationService,
} from 'src/generation/service/generation.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'
import type {
  GenerationVoiceService,
  Notice,
} from 'src/generation/voice/generation-voice.service'
import type { DownloadClientFactory } from 'src/media-operations/request-handling/download-client.factory'
import type { LLMOrchestrationService } from 'src/messages/llm/llm-orchestration.service'
import { downloadApiUrl } from 'src/utils/download-api-url'

// The shared jest setup replaces these two with stubs; this test needs the real ones.
jest.unmock('nanoid')
jest.unmock('minio')

const sandboxKey = process.env.MUAPI_SANDBOX_API_KEY?.trim()
const liveEnabled = process.env.MUAPI_LIVE === '1' && Boolean(sandboxKey)
const describeLive = liveEnabled ? describe : describe.skip

const TEST_TIMEOUT_MS = 180_000
const DELIVERY_DEADLINE_MS = 120_000
const TICK_PAUSE_MS = 500

const CHEAP_IMAGE_MODEL = 'z-image-turbo'
/** 10 seconds of this one is estimated at $2.40, over the $0.25 threshold. */
const PRICEY_VIDEO_MODEL = 'kling-v2.1-master-t2v'
const AUTO_RUN_MAX_USD = 0.25
/** Takes one image in `image_url`, so it has no room for a reference. */
const IMAGE_EDIT_MODEL = 'qwen-image-edit'
/** Billed per second of the source video; 5 seconds when none is given. */
const VIDEO_EDIT_MODEL = 'happywan-prime-video-edit'
const IMAGE_TO_VIDEO_MODEL = 'wan2.2-image-to-video'
/**
 * "Me at the zoo", 19 seconds. The download service keys a video by its exact
 * URL, so the test adds a parameter: deleting its job can then only remove the
 * files this run made.
 */
const PAGE_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw'
const PAGE_TIMEOUT_MS = 6 * 60 * 1000

const GUILD_ID = '9000000000000000001'

interface SentMessage {
  channelId: string
  content: string
  files: { name: string; sizeBytes: number }[]
  replyTo: string | null
}

interface ThreadWrite {
  channelId: string
  messages: BaseMessage[]
  followUp?: { userId: string; skill: string; data: unknown }
}

/** A fake Discord channel and thread writer that record what would be sent. */
class Recorder {
  readonly sent: SentMessage[] = []
  readonly thread: ThreadWrite[] = []

  /** What the delivery service sees as discord.js's Client. */
  readonly client = {
    isReady: () => true,
    users: {
      fetch: async () => ({ username: 'live-test', globalName: null }),
    },
    channels: {
      fetch: async (channelId: string) => ({
        isSendable: () => true,
        send: async (options: {
          content: string
          files?: { attachment: string; name: string }[]
          reply?: { messageReference: string }
        }) => {
          // the file must exist while the message is sent: delivery deletes it afterwards
          const files = await Promise.all(
            (options.files ?? []).map(async file => ({
              name: file.name,
              sizeBytes: (await stat(file.attachment)).size,
            })),
          )
          this.sent.push({
            channelId,
            content: options.content,
            files,
            replyTo: options.reply?.messageReference ?? null,
          })
          return { id: `fake-message-${this.sent.length}` }
        },
      }),
    },
  } as unknown as DiscordClient

  readonly orchestration = {
    whenIdle: async () => {},
    appendToThread: async (write: ThreadWrite) => {
      this.thread.push(write)
    },
  } as unknown as LLMOrchestrationService
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const run = promisify(execFile)

/** One line per fact the run is meant to show. */
function observed(label: string, facts: Record<string, unknown>): void {
  process.stdout.write(`[live] ${label}: ${JSON.stringify(facts)}\n`)
}

/** A Discord-snowflake-shaped ID (17 digits) that is unique per call. */
let idCounter = 0
function snowflake(): string {
  idCounter += 1
  return `9${String(Date.now()).padStart(13, '0')}${String(idCounter).padStart(3, '0')}`
}

describeLive('generation, end to end (MuAPI sandbox, Postgres, MinIO)', () => {
  const scratchDb = `gen_live_${Date.now().toString(36)}`
  const bucket = env(EnvKeys.GENERATION_BUCKET, 'generations')
  const previousDb = process.env.POSTGRES_DB

  let admin: Pool
  let drizzle: DrizzleService
  let minio: MinioClient
  let muapi: MuapiClient
  let catalog: MuapiCatalogService
  let jobs: GenerationJobsRepository
  let settings: GenerationSettingsService
  let service: GenerationService

  const allowedUsers = {
    image: snowflake(),
    video: snowflake(),
    restart: snowflake(),
  }
  const strangerId = snowflake()
  const publicBase = env(EnvKeys.MINIO_PUBLIC_URL, '').replace(/\/+$/, '')
  /** Keys this run uploaded to the bucket as inputs. */
  const inputKeys: string[] = []

  /** A user of its own for one test, put on the allowlist. */
  async function allowUser(): Promise<string> {
    const userId = snowflake()
    const { allowedUserIds } = await settings.get()
    await settings.update({ allowedUserIds: [...allowedUserIds, userId] })
    return userId
  }

  /** Makes a file with ffmpeg, puts it in the bucket, returns its public link. */
  async function putInput(
    name: string,
    contentType: string,
    ffmpegArgs: string[],
  ): Promise<{ url: string; sizeBytes: number }> {
    const dir = await mkdtemp(join(tmpdir(), 'gen-live-'))
    try {
      const file = join(dir, name)
      await run('ffmpeg', ['-loglevel', 'error', ...ffmpegArgs, file])
      const key = `live-test-input/${scratchDb}-${inputKeys.length}/${name}`
      inputKeys.push(key)
      await minio.fPutObject(bucket, key, file, { 'Content-Type': contentType })
      const url = `${publicBase}/${bucket}/${key}`
      const { size } = await stat(file)

      // MuAPI is given this link, so it has to answer without a login
      const response = await fetch(url)
      expect(response.status).toBe(200)
      expect((await response.arrayBuffer()).byteLength).toBe(size)
      return { url, sizeBytes: size }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  const putPng = (name: string) =>
    putInput(name, 'image/png', [
      '-f',
      'lavfi',
      '-i',
      'color=c=orange:size=256x256',
      '-frames:v',
      '1',
    ])

  function linked(
    ref: string,
    kind: 'image' | 'video',
    url: string,
    use: 'source' | 'reference' = 'source',
  ): GenerationInput {
    return { ref, kind, source: 'link', use, url }
  }

  async function estimateUsd(
    model: string,
    body: Record<string, unknown>,
  ): Promise<number> {
    return roundUsd((await muapi.estimateCost(model, body)).costUsd)
  }

  /** Says every notice with its fixed text, so the live run needs no LLM. */
  const fixedVoice = {
    voice: async (_channelId: string, notice: Notice) => {
      const text = notice.tail ? `${notice.text}\n${notice.tail}` : notice.text
      return { thread: text, discord: text }
    },
  } as unknown as GenerationVoiceService

  /** The background half, built fresh each call as after a restart. */
  function buildWorker() {
    const recorder = new Recorder()
    const repository = new GenerationJobsRepository(drizzle)
    const delivery = new GenerationDeliveryService(
      repository,
      recorder.client,
      recorder.orchestration,
      fixedVoice,
      minio,
      service,
    )
    const poller = new GenerationPollerService(
      repository,
      muapi,
      delivery,
      recorder.client,
    )
    return { recorder, poller }
  }

  /** Calls tick() until the job reaches one of `statuses`; returns that row. */
  async function tickUntil(
    poller: GenerationPollerService,
    jobId: string,
    statuses: GenerationJob['status'][],
  ): Promise<GenerationJob> {
    const deadline = Date.now() + DELIVERY_DEADLINE_MS
    for (;;) {
      await poller.tick()
      const row = await jobs.findById(jobId)
      if (row && statuses.includes(row.status)) return row
      if (Date.now() > deadline) {
        throw new Error(
          `Job ${jobId} still ${row?.status ?? 'missing'} after ${DELIVERY_DEADLINE_MS / 1000}s: ${row?.error ?? 'no error'}`,
        )
      }
      await sleep(TICK_PAUSE_MS)
    }
  }

  function draft(
    userId: string,
    overrides: Partial<GenerationDraft> = {},
  ): GenerationDraft {
    return {
      user: { userId, username: 'live-test', displayName: 'Live Test' },
      guildId: GUILD_ID,
      channelId: snowflake(),
      requestMessageId: snowflake(),
      taskType: 'text-to-image',
      model: CHEAP_IMAGE_MODEL,
      values: { prompt: 'a red fox sitting in fresh snow, soft light' },
      inputs: [],
      promptSummary: 'a red fox in the snow',
      ...overrides,
    }
  }

  beforeAll(async () => {
    if (!process.env.POSTGRES_USER) {
      throw new Error('POSTGRES_USER is unset: run this inside tdr-dev')
    }

    admin = new Pool({ ...getPoolConfig(), max: 1 })
    await admin.query(`CREATE DATABASE "${scratchDb}"`)
    process.env.POSTGRES_DB = scratchDb

    drizzle = new DrizzleService()
    await migrate(drizzle.db, {
      migrationsFolder: join(process.cwd(), 'drizzle'),
    })

    const { Client } = jest.requireActual<typeof import('minio')>('minio')
    minio = new Client({
      endPoint: env(EnvKeys.MINIO_HOST),
      port: +env(EnvKeys.MINIO_PORT),
      useSSL: false,
      accessKey: env(EnvKeys.MINIO_ACCESS_KEY),
      secretKey: env(EnvKeys.MINIO_SECRET_KEY),
    })

    muapi = new MuapiClient({
      baseUrl: MUAPI_DEFAULT_BASE_URL,
      apiKey: sandboxKey ?? null,
      sandbox: true,
    })
    catalog = new MuapiCatalogService(muapi)
    jobs = new GenerationJobsRepository(drizzle)
    settings = new GenerationSettingsService(drizzle)
    const guard = new GenerationGuardService(muapi, jobs, settings)
    service = new GenerationService(
      muapi,
      catalog,
      guard,
      jobs,
      // the MinIO connection is what lets it read a stored video's length
      new GenerationInputResolver(jobs, undefined, minio),
    )

    // not the test's own user: the stranger stays off the list
    await settings.update({
      enabled: true,
      allowedUserIds: Object.values(allowedUsers),
      autoRunMaxUsd: AUTO_RUN_MAX_USD,
      dailyCapUsd: 50,
      maxConcurrentPerUser: 2,
      maxConcurrentTotal: 6,
    })
  }, TEST_TIMEOUT_MS)

  afterAll(async () => {
    try {
      // the objects first: they are only known from the rows
      const rows = drizzle ? await drizzle.db.select().from(generationJobs) : []
      // a no-op for one the test already deleted; stops one still running
      for (const input of rows.flatMap(row => row.inputs)) {
        if (!input.downloadJobId) continue
        await new DownloadClient(downloadApiUrl())
          .deleteJob(input.downloadJobId)
          .catch(err =>
            console.warn(
              `Could not delete download job ${input.downloadJobId}`,
              err,
            ),
          )
      }
      for (const key of inputKeys) {
        await minio
          .removeObject(bucket, key)
          .catch(err => console.warn(`Could not remove ${bucket}/${key}`, err))
      }
      for (const output of rows.flatMap(row => row.outputs)) {
        await minio
          .removeObject(output.bucket, output.key)
          .catch(err =>
            console.warn(
              `Could not remove ${output.bucket}/${output.key}`,
              err,
            ),
          )
      }
    } finally {
      if (drizzle) await drizzle.onModuleDestroy()
      if (previousDb === undefined) delete process.env.POSTGRES_DB
      else process.env.POSTGRES_DB = previousDb
      if (admin) {
        await admin.query(`DROP DATABASE IF EXISTS "${scratchDb}" WITH (FORCE)`)
        await admin.end()
      }
    }
  }, TEST_TIMEOUT_MS)

  it(
    'delivers a text-to-image request: row, object, public URL, channel message and thread note',
    async () => {
      const request = draft(allowedUsers.image)
      const result = await service.request(request)

      expect(result.kind).toBe('submitted')
      if (result.kind !== 'submitted') return
      expect(result.job.muapiRequestId).toBeTruthy()
      expect(result.job.estimatedCostUsd).toBeLessThan(AUTO_RUN_MAX_USD)

      const worker = buildWorker()
      const done = await tickUntil(worker.poller, result.job.id, [
        'completed',
        'failed',
      ])

      expect(done.error).toBeNull()
      expect(done.status).toBe('completed')
      expect(done.outputs).toHaveLength(1)

      const [output] = done.outputs
      expect(output.bucket).toBe(bucket)
      expect(output.kind).toBe('image')

      // the object is in the bucket
      const object = await minio.statObject(output.bucket, output.key)
      expect(object.size).toBe(output.sizeBytes)
      expect(output.sizeBytes).toBeGreaterThan(0)

      // and answers on its public URL over https
      expect(output.publicUrl.startsWith('https://')).toBe(true)
      const response = await fetch(output.publicUrl)
      expect(response.status).toBe(200)
      expect((await response.arrayBuffer()).byteLength).toBe(output.sizeBytes)

      // one channel message, with the file, replying to the request
      expect(worker.recorder.sent).toHaveLength(1)
      const [message] = worker.recorder.sent
      expect(message.channelId).toBe(request.channelId)
      expect(message.replyTo).toBe(request.requestMessageId)
      expect(message.content).toContain(`<@${allowedUsers.image}>`)
      expect(message.files).toHaveLength(1)
      expect(message.files[0].sizeBytes).toBe(output.sizeBytes)

      // and the thread got the result note, with the link
      expect(worker.recorder.thread).toHaveLength(1)
      const [write] = worker.recorder.thread
      expect(write.channelId).toBe(request.channelId)
      expect(write.messages).toHaveLength(1)
      expect(String(write.messages[0].content)).toContain(output.publicUrl)
      expect(String(write.messages[0].content)).toContain(done.id)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'stops a request priced at or over the threshold at awaiting_confirmation, and confirm submits it',
    async () => {
      const result = await service.request(
        draft(allowedUsers.video, {
          taskType: 'text-to-video',
          model: PRICEY_VIDEO_MODEL,
          values: {
            prompt: 'a red fox running through snow, cinematic',
            aspect_ratio: '16:9',
            duration: 10,
          },
          promptSummary: 'a fox running',
        }),
      )

      expect(result.kind).toBe('needs_confirmation')
      if (result.kind !== 'needs_confirmation') return
      expect(result.costUsd).toBeGreaterThanOrEqual(AUTO_RUN_MAX_USD)
      expect(result.job.status).toBe('awaiting_confirmation')
      expect(result.job.muapiRequestId).toBeNull()

      const waiting = await jobs.findById(result.job.id)
      expect(waiting?.status).toBe('awaiting_confirmation')
      expect(waiting?.muapiRequestId).toBeNull()

      const confirmed = await service.confirm(result.job.id, allowedUsers.video)
      expect(confirmed.kind).toBe('submitted')
      if (confirmed.kind !== 'submitted') return
      expect(confirmed.job.muapiRequestId).toBeTruthy()

      const submitted = await jobs.findById(result.job.id)
      expect(submitted?.status).toBe('submitted')
      expect(submitted?.muapiRequestId).toBe(confirmed.job.muapiRequestId)

      // follow it to the end so nothing is left in flight
      const worker = buildWorker()
      const done = await tickUntil(worker.poller, result.job.id, [
        'completed',
        'failed',
      ])
      expect(done.error).toBeNull()
      expect(done.status).toBe('completed')
      expect(done.outputs).toHaveLength(1)
      expect(worker.recorder.sent).toHaveLength(1)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'refuses a user who is not allowed and writes no row',
    async () => {
      const before = await jobs.list({ limit: 100 })

      const result = await service.request(draft(strangerId))

      expect(result).toMatchObject({ kind: 'refused', reason: 'not_allowed' })
      expect(await jobs.list({ userId: strangerId, limit: 10 })).toHaveLength(0)
      expect(await jobs.list({ limit: 100 })).toHaveLength(before.length)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'delivers a job left in submitted with a fresh poller, as after a restart',
    async () => {
      const request = draft(allowedUsers.restart)
      const result = await service.request(request)
      expect(result.kind).toBe('submitted')
      if (result.kind !== 'submitted') return

      // nothing has polled it: it sits in `submitted`, as when the bot went down
      const left = await jobs.findById(result.job.id)
      expect(left?.status).toBe('submitted')
      expect(left?.outputs).toHaveLength(0)

      const restarted = buildWorker()
      const done = await tickUntil(restarted.poller, result.job.id, [
        'completed',
        'failed',
      ])

      expect(done.error).toBeNull()
      expect(done.status).toBe('completed')
      expect(done.outputs).toHaveLength(1)
      expect(
        (await minio.statObject(done.outputs[0].bucket, done.outputs[0].key))
          .size,
      ).toBe(done.outputs[0].sizeBytes)
      expect(restarted.recorder.sent).toHaveLength(1)
      expect(restarted.recorder.sent[0].files).toHaveLength(1)
      expect(restarted.recorder.thread).toHaveLength(1)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'edits an image given by its public link and delivers the result',
    async () => {
      const userId = await allowUser()
      const source = await putPng('source.png')

      const result = await service.request(
        draft(userId, {
          taskType: 'image-to-image',
          model: IMAGE_EDIT_MODEL,
          values: { prompt: 'turn the square blue' },
          inputs: [linked('L1', 'image', source.url)],
          promptSummary: 'a blue square',
        }),
      )

      expect(result).toMatchObject({ kind: 'submitted' })
      if (result.kind !== 'submitted') return
      expect(result.job.body).toMatchObject({ image_url: source.url })

      const worker = buildWorker()
      const done = await tickUntil(worker.poller, result.job.id, [
        'completed',
        'failed',
      ])
      expect(done.error).toBeNull()
      expect(done.status).toBe('completed')
      expect(done.outputs).toHaveLength(1)
      expect(done.outputs[0].kind).toBe('image')
      expect(worker.recorder.sent).toHaveLength(1)
      expect(worker.recorder.sent[0].files).toHaveLength(1)
      observed('image edit', {
        costUsd: done.estimatedCostUsd,
        input: source.url,
        output: done.outputs[0].publicUrl,
      })
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'prices a video edit by the length of the stored video and asks first',
    async () => {
      const userId = await allowUser()
      const source = await putInput('clip.mp4', 'video/mp4', [
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x240:rate=24',
        '-t',
        '4',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
      ])

      const result = await service.request(
        draft(userId, {
          taskType: 'video-to-video',
          model: VIDEO_EDIT_MODEL,
          values: { prompt: 'make it winter, with falling snow' },
          inputs: [linked('L1', 'video', source.url)],
          promptSummary: 'the clip in winter',
        }),
      )

      expect(result).toMatchObject({ kind: 'needs_confirmation' })
      if (result.kind !== 'needs_confirmation') return
      expect(result.note).toBeUndefined()
      expect(result.job.status).toBe('awaiting_confirmation')
      expect(result.job.muapiRequestId).toBeNull()

      const [input] = result.job.inputs
      expect(input.durationSec).toBeCloseTo(4, 1)

      const body = result.job.body as Record<string, unknown>
      expect(body).toMatchObject({ video_url: source.url })
      // the length is passed to the estimate only, never sent with the job
      expect(body.duration).toBeUndefined()

      const fourSeconds = await estimateUsd(VIDEO_EDIT_MODEL, {
        ...body,
        duration: 4,
      })
      const unsized = await estimateUsd(VIDEO_EDIT_MODEL, body)
      observed('video edit', {
        durationSec: input.durationSec,
        costUsd: result.costUsd,
        fourSecondEstimateUsd: fourSeconds,
        noDurationEstimateUsd: unsized,
      })
      expect(result.costUsd).toBe(fourSeconds)
      expect(result.costUsd).toBeLessThan(unsized)

      expect(await service.cancel(result.job.id, userId)).toMatchObject({
        status: 'cancelled',
      })
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'says a model cannot take the inputs, names others that can and writes no row',
    async () => {
      const userId = await allowUser()
      const source = await putPng('first.png')
      const reference = await putPng('second.png')

      const result = await service.request(
        draft(userId, {
          taskType: 'image-to-image',
          model: IMAGE_EDIT_MODEL,
          values: { prompt: 'put the second square on the first' },
          inputs: [
            linked('L1', 'image', source.url),
            linked('L2', 'image', reference.url, 'reference'),
          ],
        }),
      )

      expect(result).toMatchObject({ kind: 'incapable' })
      if (result.kind !== 'incapable') return
      expect(result.reasons).toEqual([
        `${IMAGE_EDIT_MODEL} takes no reference images`,
      ])
      observed('incapable', {
        reasons: result.reasons,
        alternatives: result.alternatives.map(model => model.name),
      })
      expect(result.alternatives.length).toBeGreaterThan(0)
      for (const model of result.alternatives) {
        expect(model.name).not.toBe(IMAGE_EDIT_MODEL)
        expect(model.taskType).toBe('image-to-image')
        expect(
          placeMedia(model.spec, [
            { kind: 'image', use: 'source', url: 'a' },
            { kind: 'image', use: 'reference', url: 'b' },
          ]).ok,
        ).toBe(true)
      }
      expect(await jobs.list({ userId, limit: 10 })).toHaveLength(0)
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'runs a two-step chain, the second step working on the first result',
    async () => {
      const userId = await allowUser()
      const request = draft(userId)

      const result = await service.requestChain([
        request,
        {
          ...request,
          taskType: 'image-to-video',
          model: IMAGE_TO_VIDEO_MODEL,
          values: { prompt: 'the fox looks up as snow falls' },
          inputs: [{ ref: 'S1', kind: 'image', source: 'step', use: 'source' }],
          promptSummary: 'the fox looking up',
        },
      ])

      expect(result).toMatchObject({ kind: 'needs_confirmation' })
      if (result.kind !== 'needs_confirmation') return
      expect(result.chain).toHaveLength(2)
      const [first, second] = result.chain ?? []
      expect(result.costUsd).toBeCloseTo(
        (first.estimatedCostUsd ?? 0) + (second.estimatedCostUsd ?? 0),
        6,
      )

      const confirmed = await service.confirm(first.id, userId)
      expect(confirmed).toMatchObject({ kind: 'submitted' })
      expect((await jobs.findById(second.id))?.status).toBe('waiting')

      const worker = buildWorker()
      const last = await tickUntil(worker.poller, second.id, [
        'completed',
        'failed',
        'cancelled',
      ])
      expect(last.error).toBeNull()
      expect(last.status).toBe('completed')

      const done = await jobs.findById(first.id)
      expect(done?.status).toBe('completed')
      const firstUrl = done?.outputs[0]?.publicUrl
      expect(firstUrl).toBeTruthy()
      expect(last.inputs[0].url).toBe(firstUrl)
      expect(last.body).toMatchObject({ image_url: firstUrl })
      expect(last.outputs[0].kind).toBe('video')

      expect(worker.recorder.sent).toHaveLength(2)
      const [stepPost, finalPost] = worker.recorder.sent
      expect(stepPost.content).toContain('step 1 of 2')
      expect(stepPost.content).not.toContain(`<@${userId}>`)
      expect(finalPost.content).toContain(`<@${userId}>`)
      observed('chain', {
        costUsd: result.costUsd,
        step1Output: firstUrl,
        step2Input: last.inputs[0].url,
        step2Output: last.outputs[0].publicUrl,
        posts: worker.recorder.sent.map(post => post.content),
      })
    },
    TEST_TIMEOUT_MS * 2,
  )

  it(
    'writes a video page link down as preparing, fetches the video and prices it',
    async () => {
      const userId = await allowUser()
      const url = `${PAGE_URL}&lilnas_live=${Date.now()}`
      const downloads = new DownloadClient(downloadApiUrl())

      const result = await service.request(
        draft(userId, {
          taskType: 'video-to-video',
          model: VIDEO_EDIT_MODEL,
          values: { prompt: 'make it look like a watercolour painting' },
          inputs: [
            { ref: 'L1', kind: 'page', source: 'page', use: 'source', url },
          ],
          promptSummary: 'the zoo video as a watercolour',
        }),
      )

      expect(result).toMatchObject({ kind: 'preparing' })
      if (result.kind !== 'preparing') return
      expect(result.job.status).toBe('preparing')
      expect(result.job.estimatedCostUsd).toBeNull()

      const { recorder } = buildWorker()
      const prepare = new GenerationPrepareService(
        jobs,
        service,
        new GenerationDeliveryService(
          new GenerationJobsRepository(drizzle),
          recorder.client,
          recorder.orchestration,
          fixedVoice,
          minio,
          service,
        ),
        // no Discord identity: the download service would add the made-up user
        // to lilnas-auth's list of Discord accounts
        { forDiscord: () => downloads } as unknown as DownloadClientFactory,
        recorder.client,
      )

      let row: GenerationJob | null
      try {
        const deadline = Date.now() + PAGE_TIMEOUT_MS - 30_000
        do {
          await prepare.tick()
          await sleep(TICK_PAUSE_MS)
          row = await jobs.findById(result.job.id)
        } while (
          (row?.status === 'preparing' || recorder.thread.length === 0) &&
          Date.now() < deadline
        )
      } finally {
        prepare.onModuleDestroy()
      }

      expect(row?.error).toBeNull()
      expect(row?.status).toBe('awaiting_confirmation')
      const input = row?.inputs[0]
      expect(input?.kind).toBe('video')
      expect(input?.downloadJobId).toBeTruthy()
      expect(input?.url?.startsWith(`${publicBase}/`)).toBe(true)
      observed('page link', {
        downloadJobId: input?.downloadJobId,
        video: input?.url,
        durationSec: input?.durationSec,
        costUsd: row?.estimatedCostUsd,
        costNote: row?.costNote,
        post: recorder.sent[0]?.content,
      })
      expect(input?.durationSec).toBeGreaterThan(18)
      expect(input?.durationSec).toBeLessThan(20)
      expect(row?.estimatedCostUsd).toBe(
        await estimateUsd(VIDEO_EDIT_MODEL, {
          ...(row?.body as Record<string, unknown>),
          duration: Math.ceil(input?.durationSec ?? 0),
        }),
      )
      expect(recorder.sent).toHaveLength(1)
      expect(recorder.sent[0].content).toContain('got the video')
      expect(recorder.thread[0].followUp).toEqual({
        userId,
        skill: 'generation',
        data: { stage: 'confirm', jobId: result.job.id },
      })

      await service.cancel(result.job.id, userId)

      const video = input?.url ?? ''
      expect((await fetch(video, { method: 'HEAD' })).status).toBe(200)
      await downloads.deleteJob(input?.downloadJobId ?? '')
      const gone = await fetch(video, { method: 'HEAD' })
      observed('page link cleanup', { videoStatusAfterDelete: gone.status })
      expect(gone.status).toBe(404)
    },
    PAGE_TIMEOUT_MS,
  )
})
