import { Global, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { Client } from 'discord.js'
import { MINIO_CONNECTION } from 'nestjs-minio'

import { DrizzleService } from 'src/db/drizzle.service'
import { GenerationSkill } from 'src/llm/skills/generation/skill'
import { SkillRegistry } from 'src/llm/skills/skill.registry'
import { SkillsModule } from 'src/llm/skills/skills.module'
import { LLMOrchestrationService } from 'src/messages/llm/llm-orchestration.service'

/** The app makes these global through NecordModule and NestMinioModule. */
@Global()
@Module({
  providers: [
    { provide: Client, useValue: { isReady: () => false } },
    { provide: MINIO_CONNECTION, useValue: {} },
    { provide: LLMOrchestrationService, useValue: {} },
  ],
  exports: [Client, MINIO_CONNECTION, LLMOrchestrationService],
})
class FakeAppModule {}

/** Placeholders for what the module tree's client factories read at build time. */
const FAKE_ENV = {
  RADARR_URL: 'http://radarr.test',
  RADARR_API_KEY: 'radarr-test',
  SONARR_URL: 'http://sonarr.test',
  SONARR_API_KEY: 'sonarr-test',
  EQUATIONS_URL: 'http://equations.test',
  EQUATIONS_API_KEY: 'equations-test',
}

describe('SkillsModule', () => {
  const saved = { ...process.env }

  beforeAll(() => {
    Object.assign(process.env, FAKE_ENV)
  })

  afterAll(() => {
    process.env = saved
  })

  it('registers the generation skill', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [FakeAppModule, SkillsModule],
    })
      .overrideProvider(DrizzleService)
      .useValue({ db: {} })
      .compile()

    const registry = moduleRef.get(SkillRegistry)

    expect(registry.ids()).toContain('generation')
    expect(registry.get('generation')).toBeInstanceOf(GenerationSkill)

    await moduleRef.close()
  })
})
