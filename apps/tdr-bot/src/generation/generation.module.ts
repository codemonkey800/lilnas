import { Module } from '@nestjs/common'

import { DrizzleModule } from 'src/db/drizzle.module'

import { MuapiCatalogService } from './catalog/muapi-catalog.service'
import { GenerationGuardService } from './guard/generation-guard.service'
import { GenerationInputResolver } from './inputs/generation-input-resolver.service'
import { GenerationJobsRepository } from './jobs/generation-jobs.repository'
import { MuapiClient, muapiOptionsFromEnv } from './muapi/muapi.client'
import { GenerationService } from './service/generation.service'
import { GenerationSettingsService } from './settings/generation-settings.service'

/**
 * The generation feature's database-backed core: the MuAPI client, catalog,
 * jobs, settings, guard, input resolver and request service. It does not import
 * the LLM graph, so the skills can import it without an import cycle. The
 * resolver uses the app's global Discord client and MinIO connection when there
 * are any, and the module still builds without them (graph test).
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
    GenerationInputResolver,
    GenerationService,
  ],
  exports: [
    MuapiClient,
    MuapiCatalogService,
    GenerationJobsRepository,
    GenerationSettingsService,
    GenerationGuardService,
    GenerationInputResolver,
    GenerationService,
  ],
})
export class GenerationModule {}
