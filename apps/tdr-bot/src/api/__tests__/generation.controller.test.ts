import { GenerationController } from 'src/api/generation.controller'
import type { CatalogModel } from 'src/generation/catalog/muapi-catalog.service'
import { MuapiCatalogService } from 'src/generation/catalog/muapi-catalog.service'
import { GenerationJobsRepository } from 'src/generation/jobs/generation-jobs.repository'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import { GenerationPollerService } from 'src/generation/poller/generation-poller.service'
import { GenerationSettingsService } from 'src/generation/settings/generation-settings.service'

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
