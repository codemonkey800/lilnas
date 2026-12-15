import { Controller, Get, Logger } from '@nestjs/common'

import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { GenerationJobsRepository } from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { GenerationPollerService } from 'src/generation/poller/generation-poller.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'

export interface GenerationHealth {
  /** The MuAPI client has a key. */
  configured: boolean
  /** That key is a sandbox key. */
  sandbox: boolean
  /** `settings.enabled`. */
  enabled: boolean
  /** Models in the cached catalog, loading it if empty; 0 when MuAPI is unreachable. */
  catalogModels: number
  pollerRunning: boolean
  activeJobs: number
}

@Controller('generation')
export class GenerationController {
  private readonly logger = new Logger(GenerationController.name)

  constructor(
    private readonly client: MuapiClient,
    private readonly catalog: MuapiCatalogService,
    private readonly jobs: GenerationJobsRepository,
    private readonly settings: GenerationSettingsService,
    private readonly poller: GenerationPollerService,
  ) {}

  /** Never returns a key and never throws on a MuAPI failure. */
  @Get('health')
  async health(): Promise<GenerationHealth> {
    const [settings, catalogModels, activeJobs] = await Promise.all([
      this.settings.get(),
      this.countCatalogModels(),
      this.jobs.countActive(),
    ])

    return {
      configured: this.client.configured,
      sandbox: this.client.sandbox,
      enabled: settings.enabled,
      catalogModels,
      pollerRunning: this.poller.running,
      activeJobs,
    }
  }

  private async countCatalogModels(): Promise<number> {
    try {
      return (await this.catalog.list()).length
    } catch (err) {
      this.logger.warn({ err }, 'Could not load the MuAPI catalog')
      return 0
    }
  }
}
