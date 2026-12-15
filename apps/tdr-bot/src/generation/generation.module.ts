import { Module } from '@nestjs/common'

import { DrizzleModule } from 'src/db/drizzle.module'

import { MuapiCatalogService } from './catalog/muapi-catalog.service'
import { GenerationGuardService } from './guard/generation-guard.service'
import { GenerationJobsRepository } from './jobs/generation-jobs.repository'
import { MuapiClient, muapiOptionsFromEnv } from './muapi/muapi.client'
import { GenerationService } from './service/generation.service'
import { GenerationSettingsService } from './settings/generation-settings.service'

/**
 * The generation feature's database-backed core: the MuAPI client, catalog,
 * jobs, settings, guard and request service. It needs neither Discord, MinIO
 * nor the LLM graph, so the skills can import it without an import cycle.
 */
@Module({
  imports: [DrizzleModule],
  providers: [
    {
      provide: MuapiClient,
      useFactory: () => new MuapiClient(muapiOptionsFromEnv()),
    },
    MuapiCatalogService,
    GenerationJobsRepository,
    GenerationSettingsService,
    GenerationGuardService,
    GenerationService,
  ],
  exports: [
    MuapiClient,
    MuapiCatalogService,
    GenerationJobsRepository,
    GenerationSettingsService,
    GenerationGuardService,
    GenerationService,
  ],
})
export class GenerationModule {}
