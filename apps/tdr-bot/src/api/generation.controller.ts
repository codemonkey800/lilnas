import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Logger,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Redirect,
} from '@nestjs/common'
import { Client } from 'discord.js'

import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { JobStatus, TASK_TYPES } from 'src/generation/generation.types'
import {
  GenerationInputResolver,
  InputError,
} from 'src/generation/inputs/generation-input-resolver.service'
import { GenerationJobsRepository } from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { GenerationPollerService } from 'src/generation/poller/generation-poller.service'
import { GenerationService } from 'src/generation/service/generation.service'
import type {
  GenerationSettingsIssue,
  GenerationSettingsPatch,
} from 'src/generation/settings/generation-settings.service'
import {
  GenerationSettingsError,
  GenerationSettingsService,
} from 'src/generation/settings/generation-settings.service'

import type {
  GenerationJobCounts,
  GenerationJobDetail,
  GenerationJobsResponse,
  GenerationJobView,
  GenerationModelOption,
  GenerationSettingsResponse,
  GenerationSummary,
} from './api.types'
import type {
  GenerationJobsQuery,
  GenerationModelsQuery,
} from './generation.schema'
import {
  generationJobsQuerySchema,
  generationModelsQuerySchema,
  generationSettingsPatchBodySchema,
} from './generation.schema'
import { isCancellable, roomAt, toGenerationJobView } from './generation-views'
import type { ReminderResolver as NameResolver } from './reminder-views'
import { ZodValidationPipe } from './zod-validation.pipe'

const SPEND_WINDOW_MS = 24 * 60 * 60 * 1000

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

const sumCounts = (counts: Record<JobStatus, number>): number =>
  Object.values(counts).reduce((total, n) => total + n, 0)

function invalidSettings(
  message: string,
  issues: GenerationSettingsIssue[],
): BadRequestException {
  return new BadRequestException({ message, issues })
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
    private readonly generation: GenerationService,
    private readonly discord: Client,
    private readonly inputs: GenerationInputResolver,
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

  @Get('settings')
  getSettings(): Promise<GenerationSettingsResponse> {
    return this.settingsResponse()
  }

  @Put('settings')
  async updateSettings(
    @Body(new ZodValidationPipe(generationSettingsPatchBodySchema))
    patch: GenerationSettingsPatch,
  ): Promise<GenerationSettingsResponse> {
    const checked = await this.checkDefaultModels(patch)
    try {
      await this.settings.update(checked)
    } catch (err) {
      throw err instanceof GenerationSettingsError
        ? invalidSettings(err.message, err.issues)
        : err
    }
    return this.settingsResponse()
  }

  /** Cheapest first; only general models, which are what a default can be. */
  @Get('models')
  async models(
    @Query(new ZodValidationPipe(generationModelsQuerySchema))
    { taskType }: GenerationModelsQuery,
  ): Promise<GenerationModelOption[]> {
    const models = await this.fromCatalog(() => this.catalog.list({ taskType }))

    return models
      .filter(model => model.job === model.taskType)
      .map(({ name, family, costUsd, dynamicPricing }) => ({
        name,
        family,
        costUsd,
        dynamicPricing,
      }))
      .sort((a, b) => a.costUsd - b.costUsd || a.name.localeCompare(b.name))
  }

  @Get('summary')
  async summary(): Promise<GenerationSummary> {
    const since = new Date(Date.now() - SPEND_WINDOW_MS)
    const [settings, balanceUsd, activeJobs, spend] = await Promise.all([
      this.settings.get(),
      this.readBalance(),
      this.jobs.countActive(),
      this.jobs.spentSinceByUser(since),
    ])
    const resolve = this.resolver()

    return {
      sandbox: this.client.sandbox,
      balanceUsd,
      activeJobs,
      spend: await Promise.all(
        spend.map(async row => {
          const capUsd = this.settings.isOwner(row.userId)
            ? null
            : settings.dailyCapUsd

          return {
            userId: row.userId,
            userName:
              resolve.userName(row.userId) ?? (row.userName || row.userId),
            spentUsd: row.spentUsd,
            capUsd,
            roomAt:
              capUsd === null
                ? null
                : await this.readRoomAt(row, capUsd, since),
          }
        }),
      ),
    }
  }

  @Get('jobs')
  async listJobs(
    @Query(new ZodValidationPipe(generationJobsQuerySchema))
    { status, userId, limit, cursor }: GenerationJobsQuery,
  ): Promise<GenerationJobsResponse> {
    // One extra row says whether an older page exists.
    const [rows, counts] = await Promise.all([
      this.jobs.list({
        status,
        userId,
        limit: limit + 1,
        cursor: cursor ? new Date(cursor) : undefined,
      }),
      this.countJobs(status, userId),
    ])
    const page = rows.slice(0, limit)
    const resolve = this.resolver()

    return {
      jobs: page.map(job => toGenerationJobView(job, resolve)),
      nextCursor:
        rows.length > limit
          ? (page.at(-1)?.createdAt.toISOString() ?? null)
          : null,
      counts,
    }
  }

  @Get('jobs/:id')
  async getJob(@Param('id') id: string): Promise<GenerationJobDetail> {
    const job = await this.findJob(id)
    const chain = job.chainId ? await this.jobs.listChain(job.chainId) : null
    const resolve = this.resolver()

    return {
      ...toGenerationJobView(job, resolve),
      ...(chain && {
        chain: chain.map(step => toGenerationJobView(step, resolve)),
      }),
    }
  }

  /**
   * Redirects to an input's file. The page cannot use the stored link: Discord's
   * are signed and expire.
   */
  @Get('jobs/:id/inputs/:ref')
  @Redirect()
  async inputFile(
    @Param('id') id: string,
    @Param('ref') ref: string,
  ): Promise<{ url: string }> {
    const input = (await this.findJob(id)).inputs.find(item => item.ref === ref)
    try {
      const url = input && (await this.inputs.currentUrl(input))
      if (url) return { url }
    } catch (err) {
      if (!(err instanceof InputError)) throw err
    }
    throw new NotFoundException('That input has no file to show')
  }

  /** Cancels on behalf of the job's own user. */
  @Post('jobs/:id/cancel')
  @HttpCode(200)
  async cancelJob(@Param('id') id: string): Promise<GenerationJobView> {
    const job = await this.findJob(id)
    // null: the job moved on between the read and the cancel.
    const cancelled = isCancellable(job.status)
      ? await this.generation.cancel(job.id, job.userId)
      : null
    if (!cancelled) {
      throw new ConflictException('This job can no longer be cancelled')
    }
    return toGenerationJobView(cancelled, this.resolver())
  }

  private async countJobs(
    status?: JobStatus,
    userId?: string,
  ): Promise<GenerationJobCounts> {
    // `total` is everyone's, so a person filter needs a second query.
    const [byStatus, everyone] = await Promise.all([
      this.jobs.countByStatus(userId),
      userId ? this.jobs.countByStatus() : null,
    ])

    return {
      total: sumCounts(everyone ?? byStatus),
      matching: status ? byStatus[status] : sumCounts(byStatus),
      byStatus,
    }
  }

  /** Only someone at the cap, by the page's rule, costs a query. */
  private async readRoomAt(
    { userId, spentUsd }: { userId: string; spentUsd: number },
    capUsd: number,
    since: Date,
  ): Promise<string | null> {
    if (spentUsd <= 0 || spentUsd < capUsd) return null

    const rows = await this.jobs.chargedSince(userId, since)
    return roomAt(rows, capUsd, SPEND_WINDOW_MS)?.toISOString() ?? null
  }

  private async settingsResponse(): Promise<GenerationSettingsResponse> {
    const [settings, updatedAt] = await Promise.all([
      this.settings.get(),
      this.settings.updatedAt(),
    ])

    return {
      ...settings,
      ownerUserIds: this.settings.ownerUserIds(),
      updatedAt: updatedAt.toISOString(),
    }
  }

  /**
   * Every default model the patch changes must be in the catalog under its task
   * type, and is stored under the catalog's spelling. Unchanged ones are not
   * looked up, so a save still works while MuAPI is down or after it dropped a
   * model.
   */
  private async checkDefaultModels(
    patch: GenerationSettingsPatch,
  ): Promise<GenerationSettingsPatch> {
    if (!patch.defaultModels) return patch

    const current = (await this.settings.get()).defaultModels
    const defaultModels = { ...patch.defaultModels }
    const issues: GenerationSettingsIssue[] = []

    for (const taskType of TASK_TYPES) {
      const name = defaultModels[taskType]
      if (name === undefined || name === current[taskType]) continue

      const path = `defaultModels.${taskType}`
      const model = await this.fromCatalog(() => this.catalog.get(name))
      if (!model) {
        issues.push({ path, message: `Unknown model "${name}"` })
      } else if (model.taskType !== taskType) {
        issues.push({
          path,
          message: `"${model.name}" is a ${model.taskType} model`,
        })
      } else if (model.job !== taskType) {
        issues.push({
          path,
          message: `"${model.name}" is not for general ${taskType} requests`,
        })
      } else {
        defaultModels[taskType] = model.name
      }
    }

    if (issues.length) {
      throw invalidSettings('Invalid generation settings', issues)
    }
    return { ...patch, defaultModels }
  }

  private async fromCatalog<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read()
    } catch (err) {
      this.logger.warn({ err }, 'Could not load the MuAPI catalog')
      throw new BadGatewayException('Could not load the MuAPI model catalog')
    }
  }

  private async readBalance(): Promise<number | null> {
    try {
      return (await this.client.getBalance()).balanceUsd
    } catch (err) {
      this.logger.warn({ err }, 'Could not read the MuAPI balance')
      return null
    }
  }

  private async findJob(id: string) {
    const job = await this.jobs.findById(id)
    if (!job) throw new NotFoundException('Generation job not found')
    return job
  }

  private resolver(): NameResolver {
    const members = this.discord.guilds.cache.first()?.members.cache
    return {
      userName: id =>
        members?.get(id)?.displayName ??
        this.discord.users.cache.get(id)?.displayName ??
        null,
      channelName: id => {
        const channel = this.discord.channels.cache.get(id)
        return channel && 'name' in channel && channel.name
          ? channel.name
          : null
      },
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
