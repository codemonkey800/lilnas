import { z } from 'zod'

/** A Discord snowflake: 17 to 20 digits. */
export const DISCORD_ID_PATTERN = /^\d{17,20}$/

const UsdSchema = z.number().min(0).max(1000)
const ConcurrencySchema = z.number().int().min(1).max(20)
const UserIdsSchema = z
  .array(z.string().regex(DISCORD_ID_PATTERN, 'Must be 17 to 20 digits'))
  .transform(ids => [...new Set(ids)])
const ModelNameSchema = z.string().trim().min(1)

const DefaultModelsSchema = z.object({
  'text-to-image': ModelNameSchema,
  'image-to-image': ModelNameSchema,
  'text-to-video': ModelNameSchema,
  'image-to-video': ModelNameSchema,
  'video-to-video': ModelNameSchema,
})

export const GenerationSettingsSchema = z.object({
  /** false refuses every request */
  enabled: z.boolean(),
  /** people added from the admin page */
  allowedUserIds: UserIdsSchema,
  /** a job priced under this starts without asking; 0 means always ask */
  autoRunMaxUsd: UsdSchema,
  /** per person, rolling 24 hours */
  dailyCapUsd: UsdSchema,
  maxConcurrentPerUser: ConcurrencySchema,
  maxConcurrentTotal: ConcurrencySchema,
  /** MuAPI model names */
  defaultModels: DefaultModelsSchema,
})

export type GenerationSettings = z.infer<typeof GenerationSettingsSchema>

// zod 4 has no deepPartial(): spell the patch out
export const GenerationSettingsPatchSchema = GenerationSettingsSchema.partial()
  .extend({ defaultModels: DefaultModelsSchema.partial().optional() })
  .strict()

export type GenerationSettingsPatch = z.input<
  typeof GenerationSettingsPatchSchema
>

/** Per-key schemas, used to rescue valid keys from a partly bad stored value. */
export const SCALAR_KEY_SCHEMAS = {
  enabled: GenerationSettingsSchema.shape.enabled,
  allowedUserIds: GenerationSettingsSchema.shape.allowedUserIds,
  autoRunMaxUsd: GenerationSettingsSchema.shape.autoRunMaxUsd,
  dailyCapUsd: GenerationSettingsSchema.shape.dailyCapUsd,
  maxConcurrentPerUser: GenerationSettingsSchema.shape.maxConcurrentPerUser,
  maxConcurrentTotal: GenerationSettingsSchema.shape.maxConcurrentTotal,
}
export const MODEL_NAME_SCHEMA = ModelNameSchema
