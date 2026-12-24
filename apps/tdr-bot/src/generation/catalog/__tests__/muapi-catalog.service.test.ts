import { Logger } from '@nestjs/common'

import type { ModelRequest } from 'src/generation/catalog/model-match'
import {
  CATALOG_TTL_MS,
  CatalogModel,
  DETAIL_TTL_MS,
  MuapiCatalogService,
  REFRESH_RETRY_MS,
} from 'src/generation/catalog/muapi-catalog.service'
import {
  modelDetailResponses,
  modelsResponse,
} from 'src/generation/muapi/__tests__/fixtures'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import {
  MuapiModel,
  muapiModelDetailSchema,
  muapiModelListSchema,
} from 'src/generation/muapi/muapi.schemas'

const recorded = muapiModelListSchema.parse(modelsResponse)
/** Three listable models: a smaller catalog to refresh to. */
const fluxFamily = recorded.filter(model => model.family === 'flux')
const detailOf = (name: keyof typeof modelDetailResponses) =>
  muapiModelDetailSchema.parse(modelDetailResponses[name])

/** Lets a background refresh settle. */
const flush = () => new Promise(resolve => setImmediate(resolve))

interface FakeClient {
  listModels: jest.Mock<Promise<MuapiModel[]>, []>
  getModel: jest.Mock<Promise<ReturnType<typeof detailOf>>, [string]>
}

const setup = (models: MuapiModel[] = recorded) => {
  let time = 1_000_000
  const client: FakeClient = {
    listModels: jest.fn(async () => models),
    getModel: jest.fn(async (name: string) =>
      detailOf(name as keyof typeof modelDetailResponses),
    ),
  }
  const service = new MuapiCatalogService(client as unknown as MuapiClient, {
    now: () => time,
  })

  return {
    client,
    service,
    advance: (ms: number) => {
      time += ms
    },
  }
}

const REQUEST: ModelRequest = { taskType: 'text-to-image' }

const names = (models: CatalogModel[]) => models.map(model => model.name)

describe('MuapiCatalogService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('filtering the catalog', () => {
    it('keeps the five task types and tags each model with its own', async () => {
      const { service } = setup()
      const models = await service.list()

      expect(new Set(models.map(model => model.taskType))).toEqual(
        new Set([
          'text-to-image',
          'image-to-image',
          'text-to-video',
          'image-to-video',
          'video-to-video',
        ]),
      )
      expect(
        models.find(model => model.name === 'flux-schnell')?.taskType,
      ).toBe('text-to-image')
      expect(
        models.find(model => model.name === 'wan2.7-video-edit')?.taskType,
      ).toBe('video-to-video')
    })

    it('drops other categories, coming-soon and disabled models', async () => {
      const disabled = { ...recorded[1], name: 'switched-off', enabled: false }
      const { service } = setup([...recorded, disabled])
      const listed = names(await service.list())

      // Image to 3D, Text to Audio, Text to Text and other.
      expect(listed).not.toContain('meshy-6-image-to-3d')
      expect(listed).not.toContain('elevenlabs-text-to-dialogue-v3')
      expect(listed).not.toContain('abliterated-model')
      expect(listed).not.toContain('facebook-publish')
      expect(listed).not.toContain('flux-3-image-to-image')
      expect(listed).not.toContain('switched-off')
      expect(listed).toHaveLength(recorded.length - 5)
    })

    it('filters by task type, sorted by family then price', async () => {
      const { service } = setup()

      expect(names(await service.list({ taskType: 'text-to-image' }))).toEqual([
        'flux-schnell',
        'flux-dev',
        'flux-krea-dev',
        'flux-2-dev',
        'flux-2-flex',
        'bytedance-seedream-v4',
        'z-image-turbo',
      ])
    })
  })

  describe('list cache', () => {
    it('fetches once and serves later calls from memory', async () => {
      const { service, client, advance } = setup()

      expect(service.size()).toBe(0)
      await service.list()
      advance(CATALOG_TTL_MS - 1)
      await service.list()
      await service.get('flux-schnell')

      expect(client.listModels).toHaveBeenCalledTimes(1)
      expect(service.size()).toBe(recorded.length - 5)
    })

    it('shares one fetch between concurrent callers', async () => {
      const { service, client } = setup()

      await Promise.all([
        service.list(),
        service.list(),
        service.fitting(REQUEST),
      ])

      expect(client.listModels).toHaveBeenCalledTimes(1)
    })

    it('returns the stale list after six hours and refreshes in the background', async () => {
      const { service, client, advance } = setup()
      await service.list()

      const fresh = fluxFamily
      client.listModels.mockResolvedValue(fresh)
      advance(CATALOG_TTL_MS)

      expect(await service.list()).toHaveLength(recorded.length - 5)
      expect(client.listModels).toHaveBeenCalledTimes(2)
      await flush()
      await service.list()
      expect(client.listModels).toHaveBeenCalledTimes(2)
      expect(service.size()).toBe(3)
    })

    it('keeps the old list when a refresh fails and retries after a minute', async () => {
      const { service, client, advance } = setup()
      await service.list()

      client.listModels.mockRejectedValue(new Error('upstream down'))
      advance(CATALOG_TTL_MS)

      expect(await service.list()).toHaveLength(recorded.length - 5)
      await flush()
      expect(client.listModels).toHaveBeenCalledTimes(2)

      advance(REFRESH_RETRY_MS - 1)
      expect(await service.list()).toHaveLength(recorded.length - 5)
      expect(client.listModels).toHaveBeenCalledTimes(2)

      client.listModels.mockResolvedValue(fluxFamily)
      advance(1)
      await service.list()
      expect(client.listModels).toHaveBeenCalledTimes(3)
      await flush()
      expect(service.size()).toBe(3)
    })

    it('propagates the failure when nothing is cached, then tries again', async () => {
      const { service, client } = setup()

      client.listModels.mockRejectedValueOnce(new Error('upstream down'))
      await expect(service.list()).rejects.toThrow('upstream down')
      expect(service.size()).toBe(0)

      await expect(service.list()).resolves.toHaveLength(recorded.length - 5)
      expect(client.listModels).toHaveBeenCalledTimes(2)
    })
  })

  describe('get', () => {
    it('finds a model by name and returns null for unknown or hidden ones', async () => {
      const { service } = setup()

      expect((await service.get('flux-schnell'))?.taskType).toBe(
        'text-to-image',
      )
      expect((await service.get('FLUX-SCHNELL'))?.name).toBe('flux-schnell')
      expect(await service.get('nope')).toBeNull()
      expect(await service.get('flux-3-image-to-image')).toBeNull()
    })
  })

  describe('detail', () => {
    it('caches a model schema for an hour, per model', async () => {
      const { service, client, advance } = setup()

      const first = await service.detail('flux-schnell')
      expect(first.properties).toBeDefined()
      advance(DETAIL_TTL_MS - 1)
      expect(await service.detail('flux-schnell')).toBe(first)
      await service.detail('wan2.7-video-edit')

      expect(client.getModel).toHaveBeenCalledTimes(2)
      expect(client.getModel).toHaveBeenCalledWith('flux-schnell')
      expect(client.getModel).toHaveBeenCalledWith('wan2.7-video-edit')
    })

    it('shares one fetch between concurrent callers', async () => {
      const { service, client } = setup()

      await Promise.all([
        service.detail('flux-schnell'),
        service.detail('flux-schnell'),
      ])

      expect(client.getModel).toHaveBeenCalledTimes(1)
    })

    it('serves the stale schema after an hour and keeps it when the refresh fails', async () => {
      const { service, client, advance } = setup()
      const first = await service.detail('flux-schnell')

      client.getModel.mockRejectedValue(new Error('upstream down'))
      advance(DETAIL_TTL_MS)

      expect(await service.detail('flux-schnell')).toBe(first)
      await flush()
      expect(client.getModel).toHaveBeenCalledTimes(2)

      advance(REFRESH_RETRY_MS - 1)
      expect(await service.detail('flux-schnell')).toBe(first)
      expect(client.getModel).toHaveBeenCalledTimes(2)

      const refreshed = detailOf('wan2.7-video-edit')
      client.getModel.mockResolvedValue(refreshed)
      advance(1)
      expect(await service.detail('flux-schnell')).toBe(first)
      await flush()
      expect(await service.detail('flux-schnell')).toBe(refreshed)
    })

    it('propagates a cold failure and does not remember it', async () => {
      const { service, client } = setup()
      const notFound = new MuapiError('no such model', {
        code: 'MODEL_NOT_FOUND',
        status: 404,
      })

      client.getModel.mockRejectedValueOnce(notFound)
      await expect(service.detail('nope')).rejects.toBe(notFound)

      client.getModel.mockResolvedValueOnce(detailOf('flux-schnell'))
      await expect(service.detail('nope')).resolves.toBeDefined()
      expect(client.getModel).toHaveBeenCalledTimes(2)
    })
  })

  // The matching itself is tested in model-match.test.ts.
  it('resolves, fits, offers and lists from the cached catalog', async () => {
    const { service, client } = setup()

    expect(await service.resolve('flux schnell', REQUEST)).toMatchObject({
      kind: 'exact',
      model: { name: 'flux-schnell' },
    })
    expect(names(await service.fitting(REQUEST))[0]).toBe('flux-schnell')
    expect(
      names((await service.alternatives('flux-dev', REQUEST)).models),
    ).toContain('flux-schnell')
    expect(
      names(
        (await service.toList({ taskType: 'text-to-image', query: 'flux 2' }))
          .models,
      ),
    ).toEqual(['flux-2-dev', 'flux-2-flex'])
    expect(client.listModels).toHaveBeenCalledTimes(1)
  })

  describe('loading every schema', () => {
    const cheap = detailOf('nano-banana-3-edit-cheap')
    const listed = recorded.length - 5
    /** A schema for every model: its own when recorded, else none. */
    const anyDetail = async (name: string) =>
      name in modelDetailResponses
        ? detailOf(name as keyof typeof modelDetailResponses)
        : {
            ...recorded.find(model => model.name === name)!,
            properties: {},
            required: [],
          }

    const specOf = async (service: MuapiCatalogService, name: string) =>
      (await service.get(name))!.spec.fields

    it('starts at bootstrap without holding it up, ten at a time', async () => {
      const { service, client } = setup()
      let open = 0
      let most = 0
      client.getModel.mockImplementation(async name => {
        most = Math.max(most, ++open)
        await flush()
        open -= 1
        return anyDetail(name)
      })

      expect(service.onApplicationBootstrap()).toBeUndefined()
      expect(client.getModel).not.toHaveBeenCalled()

      for (let i = 0; i < 20; i++) await flush()
      expect(client.getModel).toHaveBeenCalledTimes(listed)
      expect(most).toBe(10)
    })

    it('goes by the schema once it has loaded, and the list entry before', async () => {
      const { service } = setup([...recorded, cheap])
      const list = async () =>
        (await specOf(service, cheap.name)).find(f => f.name === 'images_list')

      expect(await list()).toMatchObject({ type: 'unknown', required: true })
      expect((await list())?.maxItems).toBeUndefined()
      await service.detail(cheap.name)
      expect(await list()).toMatchObject({ type: 'array', maxItems: 14 })
    })

    it('falls back to the list entry for a schema that failed, and tries it again', async () => {
      const { service, client, advance } = setup()
      let down = true
      client.getModel.mockImplementation(async name => {
        if (down && name === 'wan2.7-video-edit') throw new Error('down')
        return anyDetail(name)
      })
      const images = async () =>
        (await specOf(service, 'wan2.7-video-edit')).find(
          f => f.name === 'images_list',
        )

      service.onApplicationBootstrap()
      for (let i = 0; i < 20; i++) await flush()
      expect((await images())?.maxItems).toBeUndefined()

      down = false
      advance(REFRESH_RETRY_MS)
      await images()
      for (let i = 0; i < 20; i++) await flush()
      expect((await images())?.maxItems).toBe(3)
      // only the one that failed was fetched again
      expect(client.getModel).toHaveBeenCalledTimes(listed + 1)
    })

    it('loads them again with the list', async () => {
      const { service, client, advance } = setup()
      client.getModel.mockImplementation(anyDetail)
      service.onApplicationBootstrap()
      for (let i = 0; i < 20; i++) await flush()

      advance(CATALOG_TTL_MS)
      await service.list()
      for (let i = 0; i < 20; i++) await flush()

      expect(client.getModel).toHaveBeenCalledTimes(listed * 2)
    })

    it('survives MuAPI being down at startup', async () => {
      const { service, client } = setup()
      client.listModels.mockRejectedValueOnce(new Error('down'))
      client.getModel.mockImplementation(anyDetail)

      service.onApplicationBootstrap()
      await flush()
      expect(await service.list()).not.toHaveLength(0)
      for (let i = 0; i < 20; i++) await flush()
      expect(client.getModel).toHaveBeenCalledTimes(listed)
    })
  })

  describe('models that need something the bot cannot supply', () => {
    const needsJob: MuapiModel = {
      ...recorded.find(model => model.name === 'qwen-image-edit')!,
      name: 'midjourney-remix',
      inputFields: ['request_id'],
      requiredFields: ['request_id'],
    }

    it('are found by name but never listed or suggested', async () => {
      const { service } = setup([...recorded, needsJob])

      expect(names(await service.list())).not.toContain('midjourney-remix')
      expect((await service.get('midjourney-remix'))?.name).toBe(
        'midjourney-remix',
      )
      expect(await service.resolve('midjourney remix', REQUEST)).toMatchObject({
        kind: 'none',
      })
    })
  })
})
