/**
 * End to end against the real boundaries: MuAPI (sandbox key, mock outputs, no
 * charge), Postgres, the production MinIO's `generations` bucket and Nest's
 * own classes. Only Discord's channel and the LangGraph thread writer are
 * fakes, and they record what they were asked to do.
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
import { env } from '@lilnas/utils/env'
import type { Client as DiscordClient } from 'discord.js'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { stat } from 'fs/promises'
import type { Client as MinioClient } from 'minio'
import { join } from 'path'
import { Pool } from 'pg'

import { DrizzleService } from 'src/db/drizzle.service'
import { getPoolConfig } from 'src/db/pool-config'
import { generationJobs } from 'src/db/schema'
import { EnvKeys } from 'src/env'
import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { GenerationDeliveryService } from 'src/generation/delivery/generation-delivery.service'
import { GenerationGuardService } from 'src/generation/guard/generation-guard.service'
import { GenerationInputResolver } from 'src/generation/inputs/generation-input-resolver.service'
import {
  GenerationJob,
  GenerationJobsRepository,
} from 'src/generation/jobs/generation-jobs.repository'
import {
  MUAPI_DEFAULT_BASE_URL,
  MuapiClient,
} from 'src/generation/muapi/muapi.client'
import { GenerationPollerService } from 'src/generation/poller/generation-poller.service'
import {
  GenerationDraft,
  GenerationService,
} from 'src/generation/service/generation.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'
import type {
  GenerationVoiceService,
  Notice,
} from 'src/generation/voice/generation-voice.service'
import type { LLMOrchestrationService } from 'src/messages/llm/llm-orchestration.service'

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
}

/** A fake Discord channel and thread writer that record what would be sent. */
class Recorder {
  readonly sent: SentMessage[] = []
  readonly thread: ThreadWrite[] = []

  /** What the delivery service sees as discord.js's Client. */
  readonly client = {
    isReady: () => true,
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
      new GenerationInputResolver(jobs),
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
})
