import { Logger } from '@nestjs/common'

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

    it('filters by task type, family and query, sorted by family then price', async () => {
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
      expect(names(await service.list({ family: 'FLUX-2' }))).toEqual([
        'flux-2-klein-4b-turbo-edit',
        'flux-2-dev',
        'flux-2-flex',
      ])
      expect(
        names(await service.list({ family: 'wan2.2', query: 'video' })),
      ).toEqual(['wan2.2-5b-fast-t2v'])
    })

    it('matches the query against name, family and description words', async () => {
      const { service } = setup()
      const wan = await service.list({ query: 'wan edit' })

      expect(names(wan)).toEqual(
        expect.arrayContaining([
          'wan2.7-video-edit',
          'happywan-prime-video-edit',
        ]),
      )
      expect(names(await service.list({ query: 'schnell' }))).toEqual([
        'flux-schnell',
      ])

      const withDescription = recorded.find(
        model => model.name === 'z-image-turbo',
      ) as MuapiModel
      const described = setup([
        { ...withDescription, description: 'A moonlit lagoon painter' },
      ])

      expect(names(await described.service.list({ query: 'lagoon' }))).toEqual([
        'z-image-turbo',
      ])
      expect(await service.list({ query: 'banana unicorn' })).toEqual([])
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

      await Promise.all([service.list(), service.list(), service.resolve('x')])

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

  describe('resolve', () => {
    it('treats names that normalise equal as exact, whatever the task type', async () => {
      const { service } = setup()

      for (const query of [
        'happy wan prime video edit',
        'HappyWan-Prime-Video-Edit',
        'happywan prime videoedit',
      ]) {
        const result = await service.resolve(query, 'text-to-image')

        expect(result).toMatchObject({
          kind: 'exact',
          model: { name: 'happywan-prime-video-edit' },
        })
      }
    })

    it('lets a query that is a model name win over any scoring', async () => {
      const { service } = setup()

      // "flux-dev" would otherwise be ambiguous with flux-krea-dev and flux-2-dev.
      expect(await service.resolve('flux-dev', 'image-to-image')).toMatchObject(
        { kind: 'exact', model: { name: 'flux-dev' } },
      )
    })

    it('prefers the literal name when several names normalise equal', async () => {
      const flux = recorded.find(
        model => model.name === 'flux-dev',
      ) as MuapiModel
      const { service } = setup([...recorded, { ...flux, name: 'fluxdev' }])

      expect(await service.resolve('fluxdev')).toMatchObject({
        kind: 'exact',
        model: { name: 'fluxdev' },
      })
    })

    it('calls "wan video edit" ambiguous between the wan edit models, best first', async () => {
      const { service } = setup()
      const result = await service.resolve('wan video edit')

      expect(result.kind).toBe('ambiguous')
      if (result.kind !== 'ambiguous') return
      expect(names(result.candidates)).toEqual([
        'wan2.7-video-edit',
        'happywan-prime-video-edit',
      ])
    })

    it('resolves "flux schnell" to flux-schnell', async () => {
      const { service } = setup()

      expect(await service.resolve('flux schnell')).toMatchObject({
        kind: 'exact',
        model: { name: 'flux-schnell', taskType: 'text-to-image' },
      })
    })

    it('resolves "happy horse video edit" to happy-horse-1.1-video-edit', async () => {
      const { service } = setup()

      expect(await service.resolve('happy horse video edit')).toMatchObject({
        kind: 'exact',
        model: { name: 'happy-horse-1.1-video-edit' },
      })
    })

    it('answers none with the cheapest models as suggestions when nothing matches', async () => {
      const { service } = setup()

      expect(await service.resolve('banana unicorn')).toEqual({
        kind: 'none',
        suggestions: expect.any(Array),
      })

      const any = await service.resolve('banana unicorn')
      const video = await service.resolve('banana unicorn', 'text-to-video')

      expect(any.kind === 'none' && names(any.suggestions)).toEqual([
        'flux-schnell',
        'z-image-turbo',
        'flux-2-klein-4b-turbo-edit',
      ])
      expect(video.kind === 'none' && names(video.suggestions)).toEqual([
        'wan2.2-5b-fast-t2v',
        'grok-imagine-text-to-video',
        'flux-3-text-to-video',
      ])
    })

    it('answers none with no suggestions when the catalog is empty', async () => {
      const { service } = setup([])

      expect(await service.resolve('anything')).toEqual({
        kind: 'none',
        suggestions: [],
      })
    })

    it('breaks a tie with the cheaper model first and lists 2 to 5 candidates', async () => {
      const { service } = setup()
      const result = await service.resolve('flux 2')

      expect(result.kind).toBe('ambiguous')
      if (result.kind !== 'ambiguous') return
      // flux-2-dev and flux-2-flex score the same; dev costs less.
      expect(names(result.candidates).slice(0, 2)).toEqual([
        'flux-2-dev',
        'flux-2-flex',
      ])
      expect(result.candidates.length).toBeGreaterThanOrEqual(2)
      expect(result.candidates.length).toBeLessThanOrEqual(5)

      const broad = await service.resolve('video')
      expect(broad.kind === 'ambiguous' && broad.candidates).toHaveLength(5)
    })

    it('prefers models of the given task type', async () => {
      const { service } = setup()
      const plain = await service.resolve('flux 3')
      const typed = await service.resolve('flux 3', 'text-to-video')

      expect(plain.kind === 'ambiguous' && plain.candidates[0].name).toBe(
        'flux-3-video-extend',
      )
      expect(typed.kind === 'ambiguous' && typed.candidates[0].name).toBe(
        'flux-3-text-to-video',
      )
    })

    it('does not exclude other task types when one is preferred', async () => {
      const { service } = setup()

      expect(
        await service.resolve('flux schnell', 'text-to-video'),
      ).toMatchObject({ kind: 'exact', model: { name: 'flux-schnell' } })
    })
  })

  describe('families', () => {
    it('counts models per family with the lowest price, sorted by family', async () => {
      const { service } = setup()
      const families = await service.families('text-to-image')

      expect(families).toEqual([
        { family: 'flux', count: 3, fromUsd: 0.003 },
        { family: 'flux-2', count: 2, fromUsd: 0.015 },
        { family: 'seedream', count: 1, fromUsd: 0.04 },
        { family: 'z-image', count: 1, fromUsd: 0.007 },
      ])
    })

    it('spans every task type without one', async () => {
      const { service } = setup()
      const families = await service.families()

      expect(families.find(entry => entry.family === 'flux-2')).toEqual({
        family: 'flux-2',
        count: 3,
        fromUsd: 0.0078,
      })
      expect(families.find(entry => entry.family === 'gemini-omni')).toEqual({
        family: 'gemini-omni',
        count: 5,
        fromUsd: 0.56,
      })
      expect(families.some(entry => entry.family === 'meshy')).toBe(false)
    })
  })
})
