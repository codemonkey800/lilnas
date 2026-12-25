import { env } from '@lilnas/utils/env'
import { Inject, Injectable, Logger, Optional } from '@nestjs/common'
import { eq } from 'drizzle-orm'

import { DrizzleService } from 'src/db/drizzle.service'
import { generationSettings } from 'src/db/schema'
import { EnvKeys } from 'src/env'
import { TASK_TYPES } from 'src/generation/generation.types'
import {
  DISCORD_ID_PATTERN,
  GenerationSettings,
  GenerationSettingsPatch,
  GenerationSettingsPatchSchema,
  GenerationSettingsSchema,
  MODEL_NAME_SCHEMA,
  SCALAR_KEY_SCHEMAS,
} from 'src/generation/settings/generation-settings.schema'

export type { GenerationSettings, GenerationSettingsPatch }

const SETTINGS_ROW_ID = 'default'

/** How long a read is reused; a value edited in the database lands within this. */
export const SETTINGS_CACHE_MS = 30_000

export const DEFAULT_GENERATION_SETTINGS: GenerationSettings = {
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
}

export interface GenerationSettingsIssue {
  path: string
  message: string
}

export class GenerationSettingsError extends Error {
  constructor(readonly issues: GenerationSettingsIssue[]) {
    super(
      `Invalid generation settings: ${issues.map(i => `${i.path}: ${i.message}`).join('; ')}`,
    )
    this.name = 'GenerationSettingsError'
  }
}

export interface GenerationSettingsServiceOptions {
  /** Milliseconds since the epoch; tests pass a fake clock. */
  now?: () => number
}

export const GENERATION_SETTINGS_OPTIONS = 'GENERATION_SETTINGS_OPTIONS'

interface Snapshot {
  settings: GenerationSettings
  updatedAt: Date
  readAt: number
}

function cloneDefaults(): GenerationSettings {
  return {
    ...DEFAULT_GENERATION_SETTINGS,
    allowedUserIds: [],
    defaultModels: { ...DEFAULT_GENERATION_SETTINGS.defaultModels },
  }
}

function toIssues(
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): GenerationSettingsIssue[] {
  return issues.map(i => ({
    path: i.path.map(String).join('.'),
    message: i.message,
  }))
}

@Injectable()
export class GenerationSettingsService {
  private readonly logger = new Logger(GenerationSettingsService.name)
  private readonly now: () => number
  private snapshot: Snapshot | null = null

  constructor(
    private readonly drizzle: DrizzleService,
    @Optional()
    @Inject(GENERATION_SETTINGS_OPTIONS)
    options?: GenerationSettingsServiceOptions,
  ) {
    this.now = options?.now ?? Date.now
  }

  async get(): Promise<GenerationSettings> {
    return (await this.load()).settings
  }

  async updatedAt(): Promise<Date> {
    return (await this.load()).updatedAt
  }

  async update(patch: GenerationSettingsPatch): Promise<GenerationSettings> {
    const parsedPatch = GenerationSettingsPatchSchema.safeParse(patch)
    if (!parsedPatch.success) {
      throw new GenerationSettingsError(toIssues(parsedPatch.error.issues))
    }

    const current = await this.get()
    const { defaultModels, ...rest } = parsedPatch.data
    const merged = GenerationSettingsSchema.safeParse({
      ...current,
      ...stripUndefined(rest),
      defaultModels: {
        ...current.defaultModels,
        ...stripUndefined(defaultModels ?? {}),
      },
    })
    if (!merged.success) {
      throw new GenerationSettingsError(toIssues(merged.error.issues))
    }

    const updatedAt = new Date(this.now())
    await this.drizzle.db
      .insert(generationSettings)
      .values({ id: SETTINGS_ROW_ID, data: merged.data, updatedAt })
      .onConflictDoUpdate({
        target: generationSettings.id,
        set: { data: merged.data, updatedAt },
      })
    this.snapshot = {
      settings: merged.data,
      updatedAt,
      readAt: this.now(),
    }
    return merged.data
  }

  /** IDs from GENERATION_ALLOWED_USER_IDS: always allowed, not editable. */
  ownerUserIds(): string[] {
    const ids = env(EnvKeys.GENERATION_ALLOWED_USER_IDS, '')
      .split(',')
      .map(id => id.trim())
      .filter(id => DISCORD_ID_PATTERN.test(id))
    return [...new Set(ids)]
  }

  /** An owner is always allowed, with no spend cap and no job limit. */
  isOwner(userId: string): boolean {
    return this.ownerUserIds().includes(userId)
  }

  /** Owners plus allowedUserIds. */
  async isAllowed(userId: string): Promise<boolean> {
    if (this.isOwner(userId)) return true
    return (await this.get()).allowedUserIds.includes(userId)
  }

  private async load(): Promise<Snapshot> {
    const cached = this.snapshot
    if (cached && this.now() - cached.readAt < SETTINGS_CACHE_MS) return cached

    const rows = await this.drizzle.db
      .select()
      .from(generationSettings)
      .where(eq(generationSettings.id, SETTINGS_ROW_ID))
      .limit(1)
    const row = rows[0]

    const readAt = this.now()
    if (!row) {
      const defaults = cloneDefaults()
      const updatedAt = new Date(readAt)
      await this.drizzle.db
        .insert(generationSettings)
        .values({ id: SETTINGS_ROW_ID, data: defaults, updatedAt })
        .onConflictDoNothing()
      this.logger.log({}, 'Seeded default generation settings')
      this.snapshot = { settings: defaults, updatedAt, readAt }
      return this.snapshot
    }

    this.snapshot = {
      settings: this.rescue(row.data),
      updatedAt: row.updatedAt,
      readAt,
    }
    return this.snapshot
  }

  /** Valid keys are kept; a bad or missing key falls back to its default. */
  private rescue(data: unknown): GenerationSettings {
    const defaults = cloneDefaults()
    if (data == null || typeof data !== 'object' || Array.isArray(data)) {
      this.logger.warn(
        { data },
        'Stored generation settings invalid, using defaults',
      )
      return defaults
    }
    const stored = data as Record<string, unknown>
    const result: GenerationSettings = defaults
    const bad: GenerationSettingsIssue[] = []

    for (const key of Object.keys(SCALAR_KEY_SCHEMAS) as Array<
      keyof typeof SCALAR_KEY_SCHEMAS
    >) {
      const parsed = SCALAR_KEY_SCHEMAS[key].safeParse(stored[key])
      if (parsed.success) {
        Object.assign(result, { [key]: parsed.data })
      } else {
        bad.push(
          ...toIssues(
            parsed.error.issues.map(i => ({ ...i, path: [key, ...i.path] })),
          ),
        )
      }
    }

    const models = stored.defaultModels
    const modelsRecord =
      models != null && typeof models === 'object' && !Array.isArray(models)
        ? (models as Record<string, unknown>)
        : {}
    for (const task of TASK_TYPES) {
      const parsed = MODEL_NAME_SCHEMA.safeParse(modelsRecord[task])
      if (parsed.success) {
        result.defaultModels[task] = parsed.data
      } else {
        bad.push({
          path: `defaultModels.${task}`,
          message: parsed.error.issues[0]?.message ?? 'Invalid',
        })
      }
    }

    if (bad.length) {
      this.logger.warn(
        { issues: bad },
        'Stored generation settings invalid or incomplete, using defaults for those keys',
      )
    }
    return result
  }
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined),
  ) as Partial<T>
}
