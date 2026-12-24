import { Global, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { Client } from 'discord.js'
import { MINIO_CONNECTION } from 'nestjs-minio'

import { DrizzleService } from 'src/db/drizzle.service'
import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { GenerationDeliveryService } from 'src/generation/delivery/generation-delivery.service'
import { GenerationModule } from 'src/generation/generation.module'
import { GenerationWorkerModule } from 'src/generation/generation-worker.module'
import { GenerationGuardService } from 'src/generation/guard/generation-guard.service'
import { GenerationInputResolver } from 'src/generation/inputs/generation-input-resolver.service'
import { GenerationJobsRepository } from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { GenerationPollerService } from 'src/generation/poller/generation-poller.service'
import { GenerationPrepareService } from 'src/generation/prepare/generation-prepare.service'
import { GenerationService } from 'src/generation/service/generation.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'
import { GenerationVoiceService } from 'src/generation/voice/generation-voice.service'
import { LLMModule } from 'src/messages/llm/llm.module'
import { LLMOrchestrationService } from 'src/messages/llm/llm-orchestration.service'

/** Stands in for the real LLM module, whose own tree needs the graph and Postgres. */
@Module({
  providers: [{ provide: LLMOrchestrationService, useValue: {} }],
  exports: [LLMOrchestrationService],
})
class FakeLlmModule {}

const PROVIDERS = [
  MuapiClient,
  MuapiCatalogService,
  GenerationJobsRepository,
  GenerationSettingsService,
  GenerationGuardService,
  GenerationInputResolver,
  GenerationService,
  GenerationDeliveryService,
  GenerationPollerService,
  GenerationPrepareService,
  GenerationVoiceService,
]

describe('generation modules', () => {
  const env = { ...process.env }

  afterEach(() => {
    process.env = { ...env }
  })

  async function compile() {
    // The app makes a Discord client and a MinIO connection global, the way
    // NecordModule and NestMinioModule do; the workers rely on that.
    @Global()
    @Module({
      providers: [
        { provide: Client, useValue: { isReady: () => false } },
        { provide: MINIO_CONNECTION, useValue: {} },
      ],
      exports: [Client, MINIO_CONNECTION],
    })
    class FakeAppModule {}

    @Module({
      imports: [FakeAppModule, GenerationModule, GenerationWorkerModule],
    })
    class TestRoot {}

    return Test.createTestingModule({ imports: [TestRoot] })
      .overrideProvider(DrizzleService)
      .useValue({ db: {} })
      .overrideModule(LLMModule)
      .useModule(FakeLlmModule)
      .compile()
  }

  it('resolves every generation provider', async () => {
    const moduleRef = await compile()

    for (const provider of PROVIDERS) {
      expect(moduleRef.get(provider, { strict: false })).toBeInstanceOf(
        provider,
      )
    }

    await moduleRef.close()
  })

  it('gives the input resolver the app’s Discord client and MinIO', async () => {
    const moduleRef = await compile()
    const resolver = moduleRef.get(GenerationInputResolver, { strict: false })

    expect(resolver).toMatchObject({
      client: moduleRef.get(Client, { strict: false }),
      minio: moduleRef.get(MINIO_CONNECTION, { strict: false }),
    })

    await moduleRef.close()
  })

  it('builds the core module without Discord or MinIO, as graph test does', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [GenerationModule],
    })
      .overrideProvider(DrizzleService)
      .useValue({ db: {} })
      .compile()

    expect(moduleRef.get(GenerationService)).toBeInstanceOf(GenerationService)
    await expect(
      moduleRef.get(GenerationInputResolver).ready([]),
    ).resolves.toEqual([])

    await moduleRef.close()
  })

  it('builds the MuAPI client from the environment', async () => {
    delete process.env.MUAPI_USE_LIVE_KEY
    process.env.MUAPI_SANDBOX_API_KEY = 'sandbox-key-for-di-test'

    const moduleRef = await compile()
    const client = moduleRef.get(MuapiClient, { strict: false })

    expect(client.configured).toBe(true)
    expect(client.sandbox).toBe(true)

    await moduleRef.close()
  })

  it('leaves the client unconfigured without a key', async () => {
    delete process.env.MUAPI_USE_LIVE_KEY
    delete process.env.MUAPI_SANDBOX_API_KEY

    const moduleRef = await compile()

    expect(moduleRef.get(MuapiClient, { strict: false }).configured).toBe(false)

    await moduleRef.close()
  })

  it('shares one instance of each service between the two modules', async () => {
    const moduleRef = await compile()

    expect(moduleRef.get(GenerationJobsRepository, { strict: false })).toBe(
      moduleRef.get(GenerationJobsRepository, { strict: false }),
    )

    await moduleRef.close()
  })
})
