import { Logger } from '@nestjs/common'

import { DrizzleService } from 'src/db/drizzle.service'
import {
  DEFAULT_GENERATION_SETTINGS,
  GenerationSettingsError,
  GenerationSettingsPatch,
  GenerationSettingsService,
} from 'src/generation/settings/generation-settings.service'

interface Chain {
  [method: string]: jest.Mock
}
interface Call {
  method: string
  args: unknown[]
}

const OWNER = '123456789012345678'
const FRIEND = '223456789012345678'
const STRANGER = '323456789012345678'

/** Fake Drizzle: every builder method returns the chain; awaiting yields the stored rows. */
function setup(initialRows: unknown[]) {
  let rows = initialRows
  const calls: Call[] = []
  const chain: Chain = {}
  for (const method of [
    'select',
    'from',
    'where',
    'limit',
    'insert',
    'values',
    'onConflictDoNothing',
    'onConflictDoUpdate',
  ]) {
    chain[method] = jest.fn((...args: unknown[]) => {
      calls.push({ method, args })
      return chain
    })
  }
  ;(chain as unknown as PromiseLike<unknown>).then = ((
    resolve: (v: unknown) => unknown,
  ) => Promise.resolve(rows).then(resolve)) as never

  let clock = 1_000_000
  const service = new GenerationSettingsService(
    { db: chain } as unknown as DrizzleService,
    { now: () => clock },
  )
  return {
    service,
    calls,
    setRows: (next: unknown[]) => {
      rows = next
    },
    advance: (ms: number) => {
      clock += ms
    },
    selects: () => calls.filter(c => c.method === 'select').length,
    written: () =>
      calls.filter(c => c.method === 'values').map(c => c.args[0]) as Array<{
        id: string
        data: unknown
        updatedAt: Date
      }>,
  }
}

const rowOf = (data: unknown, updatedAt = new Date('2026-01-01T00:00:00Z')) => [
  { id: 'default', data, updatedAt },
]

describe('GenerationSettingsService', () => {
  let warn: jest.SpyInstance

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    delete process.env.GENERATION_ALLOWED_USER_IDS
  })

  afterEach(() => {
    jest.restoreAllMocks()
    delete process.env.GENERATION_ALLOWED_USER_IDS
  })

  describe('get', () => {
    it('seeds the defaults when the row is missing', async () => {
      const t = setup([])
      expect(await t.service.get()).toEqual(DEFAULT_GENERATION_SETTINGS)
      const [seed] = t.written()
      expect(seed.id).toBe('default')
      expect(seed.data).toEqual(DEFAULT_GENERATION_SETTINGS)
      expect(t.calls.some(c => c.method === 'onConflictDoNothing')).toBe(true)
    })

    it('has the specified defaults', () => {
      expect(DEFAULT_GENERATION_SETTINGS).toEqual({
        enabled: true,
        allowedUserIds: [],
        autoRunMaxUsd: 0.25,
        dailyCapUsd: 10,
        maxConcurrentPerUser: 2,
        maxConcurrentTotal: 4,
        defaultModels: {
          'text-to-image': 'z-image-turbo',
          'image-to-image': 'flux-2-klein-4b-turbo-edit',
          'text-to-video': 'wan2.2-5b-fast-t2v',
          'image-to-video': 'seedance-pro-i2v-fast',
          'video-to-video': 'wan2.7-video-edit',
        },
      })
    })

    it('returns a stored value as is', async () => {
      const stored = {
        ...DEFAULT_GENERATION_SETTINGS,
        enabled: false,
        allowedUserIds: [FRIEND],
        autoRunMaxUsd: 0,
        dailyCapUsd: 3.5,
      }
      const t = setup(rowOf(stored))
      expect(await t.service.get()).toEqual(stored)
      expect(warn).not.toHaveBeenCalled()
      expect(t.written()).toEqual([])
    })

    it('fills a key added later with its default and warns', async () => {
      const older: Partial<typeof DEFAULT_GENERATION_SETTINGS> = {
        ...DEFAULT_GENERATION_SETTINGS,
      }
      delete older.maxConcurrentTotal
      const t = setup(rowOf({ ...older, dailyCapUsd: 5 }))
      const settings = await t.service.get()
      expect(settings.dailyCapUsd).toBe(5)
      expect(settings.maxConcurrentTotal).toBe(4)
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('fills a missing default model per task type', async () => {
      const t = setup(
        rowOf({
          ...DEFAULT_GENERATION_SETTINGS,
          defaultModels: { 'text-to-image': 'my-model' },
        }),
      )
      const { defaultModels } = await t.service.get()
      expect(defaultModels['text-to-image']).toBe('my-model')
      expect(defaultModels['text-to-video']).toBe(
        DEFAULT_GENERATION_SETTINGS.defaultModels['text-to-video'],
      )
      expect(warn).toHaveBeenCalled()
    })

    it('falls back per key for invalid values and never throws', async () => {
      const t = setup(
        rowOf({
          enabled: 'yes',
          allowedUserIds: ['nope'],
          autoRunMaxUsd: -1,
          dailyCapUsd: 20,
          maxConcurrentPerUser: 0,
          maxConcurrentTotal: 99,
          defaultModels: 'wan',
        }),
      )
      expect(await t.service.get()).toEqual({
        ...DEFAULT_GENERATION_SETTINGS,
        dailyCapUsd: 20,
      })
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it.each([null, 'text', ['a'], 7])(
      'uses the defaults when the stored data is %p',
      async data => {
        const t = setup(rowOf(data))
        expect(await t.service.get()).toEqual(DEFAULT_GENERATION_SETTINGS)
        expect(warn).toHaveBeenCalled()
      },
    )

    it('reads the row at most once every 30 seconds', async () => {
      const t = setup(rowOf({ ...DEFAULT_GENERATION_SETTINGS }))
      await t.service.get()
      t.setRows(rowOf({ ...DEFAULT_GENERATION_SETTINGS, dailyCapUsd: 99 }))

      t.advance(29_999)
      expect((await t.service.get()).dailyCapUsd).toBe(10)
      expect(t.selects()).toBe(1)

      t.advance(1)
      expect((await t.service.get()).dailyCapUsd).toBe(99)
      expect(t.selects()).toBe(2)
    })

    it('reports the row updatedAt', async () => {
      const at = new Date('2026-02-03T04:05:06Z')
      const t = setup(rowOf({ ...DEFAULT_GENERATION_SETTINGS }, at))
      expect(await t.service.updatedAt()).toEqual(at)
    })
  })

  describe('update', () => {
    it('merges the patch, writes it, and refreshes the cache', async () => {
      const t = setup(rowOf({ ...DEFAULT_GENERATION_SETTINGS }))
      const next = await t.service.update({
        dailyCapUsd: 25,
        allowedUserIds: [FRIEND, FRIEND, STRANGER],
        defaultModels: { 'text-to-image': 'other-model' },
      })

      expect(next.dailyCapUsd).toBe(25)
      expect(next.allowedUserIds).toEqual([FRIEND, STRANGER])
      expect(next.defaultModels).toEqual({
        ...DEFAULT_GENERATION_SETTINGS.defaultModels,
        'text-to-image': 'other-model',
      })
      expect(next.autoRunMaxUsd).toBe(0.25)

      const [write] = t.written()
      expect(write.data).toEqual(next)
      expect(t.calls.some(c => c.method === 'onConflictDoUpdate')).toBe(true)

      // The database still returns the old row, but the cache holds the write.
      expect(await t.service.get()).toEqual(next)
      expect(t.selects()).toBe(1)
      expect(await t.service.updatedAt()).toEqual(write.updatedAt)
    })

    it('allows autoRunMaxUsd of 0', async () => {
      const t = setup(rowOf({ ...DEFAULT_GENERATION_SETTINGS }))
      expect((await t.service.update({ autoRunMaxUsd: 0 })).autoRunMaxUsd).toBe(
        0,
      )
    })

    const failures: Array<[string, GenerationSettingsPatch, string]> = [
      ['negative autoRunMaxUsd', { autoRunMaxUsd: -0.01 }, 'autoRunMaxUsd'],
      ['autoRunMaxUsd over 1000', { autoRunMaxUsd: 1000.01 }, 'autoRunMaxUsd'],
      ['negative dailyCapUsd', { dailyCapUsd: -1 }, 'dailyCapUsd'],
      ['dailyCapUsd over 1000', { dailyCapUsd: 1001 }, 'dailyCapUsd'],
      ['NaN dailyCapUsd', { dailyCapUsd: NaN }, 'dailyCapUsd'],
      [
        'maxConcurrentPerUser of 0',
        { maxConcurrentPerUser: 0 },
        'maxConcurrentPerUser',
      ],
      [
        'maxConcurrentPerUser over 20',
        { maxConcurrentPerUser: 21 },
        'maxConcurrentPerUser',
      ],
      [
        'fractional maxConcurrentTotal',
        { maxConcurrentTotal: 2.5 },
        'maxConcurrentTotal',
      ],
      [
        'maxConcurrentTotal over 20',
        { maxConcurrentTotal: 50 },
        'maxConcurrentTotal',
      ],
      [
        'a 16 digit user ID',
        { allowedUserIds: ['1234567890123456'] },
        'allowedUserIds.0',
      ],
      [
        'a 21 digit user ID',
        { allowedUserIds: ['123456789012345678901'] },
        'allowedUserIds.0',
      ],
      [
        'a non-numeric user ID',
        { allowedUserIds: [FRIEND, '12345678901234567x'] },
        'allowedUserIds.1',
      ],
      [
        'an empty model name',
        { defaultModels: { 'text-to-video': '' } },
        'defaultModels.text-to-video',
      ],
      [
        'a blank model name',
        { defaultModels: { 'image-to-video': '   ' } },
        'defaultModels.image-to-video',
      ],
      [
        'a non-boolean enabled',
        { enabled: 'no' as unknown as boolean },
        'enabled',
      ],
      [
        'an unknown key',
        { dailyCap: 5 } as unknown as GenerationSettingsPatch,
        '',
      ],
    ]

    it.each(failures)(
      'rejects %s and writes nothing',
      async (_name, patch, path) => {
        const t = setup(rowOf({ ...DEFAULT_GENERATION_SETTINGS }))
        const err = await t.service.update(patch).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(GenerationSettingsError)
        const { issues } = err as GenerationSettingsError
        expect(issues.length).toBeGreaterThan(0)
        if (path) expect(issues.map(i => i.path)).toContain(path)
        expect(t.written()).toEqual([])
        expect((await t.service.get()).dailyCapUsd).toBe(10)
      },
    )

    it('reports every issue in one error', async () => {
      const t = setup(rowOf({ ...DEFAULT_GENERATION_SETTINGS }))
      const err = (await t.service
        .update({ dailyCapUsd: -1, maxConcurrentTotal: 0 })
        .catch((e: unknown) => e)) as GenerationSettingsError
      expect(err.issues.map(i => i.path).sort()).toEqual([
        'dailyCapUsd',
        'maxConcurrentTotal',
      ])
      expect(err.message).toContain('dailyCapUsd')
    })
  })

  describe('ownerUserIds and isAllowed', () => {
    it('is empty when the variable is unset or blank', () => {
      const t = setup([])
      expect(t.service.ownerUserIds()).toEqual([])
      process.env.GENERATION_ALLOWED_USER_IDS = '  '
      expect(t.service.ownerUserIds()).toEqual([])
    })

    it('parses a comma-separated list, dropping blanks, junk and repeats', () => {
      const t = setup([])
      process.env.GENERATION_ALLOWED_USER_IDS = ` ${OWNER} ,, abc,123,${FRIEND},${OWNER},<@${STRANGER}>,12345678901234567890123`
      expect(t.service.ownerUserIds()).toEqual([OWNER, FRIEND])
    })

    it('allows an owner, an added person, and not a stranger', async () => {
      process.env.GENERATION_ALLOWED_USER_IDS = OWNER
      const t = setup(
        rowOf({ ...DEFAULT_GENERATION_SETTINGS, allowedUserIds: [FRIEND] }),
      )
      expect(await t.service.isAllowed(OWNER)).toBe(true)
      expect(await t.service.isAllowed(FRIEND)).toBe(true)
      expect(await t.service.isAllowed(STRANGER)).toBe(false)
    })

    it('does not need the database for an owner', async () => {
      process.env.GENERATION_ALLOWED_USER_IDS = OWNER
      const t = setup([])
      expect(await t.service.isAllowed(OWNER)).toBe(true)
      expect(t.selects()).toBe(0)
    })
  })
})
