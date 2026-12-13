import { z } from 'zod'

/** `is_enabled` and `is_coming_soon` arrive as 0|1; accept real booleans too. */
const flagSchema = z.union([z.boolean(), z.number()]).transform(Boolean)

const modelShape = {
  name: z.string(),
  description: z
    .string()
    .nullish()
    .transform(value => value ?? ''),
  category: z.string(),
  family: z
    .string()
    .nullish()
    .transform(value => value ?? ''),
  cost: z.number(),
  dynamic_pricing: z
    .boolean()
    .nullish()
    .transform(value => value ?? false),
  endpoint: z.string(),
  /** The path segment the run route really lives at; see `toModel`. */
  endpoint_url: z.string().nullish(),
  input_fields: z
    .array(z.string())
    .nullish()
    .transform(value => value ?? []),
  required_fields: z
    .array(z.string())
    .nullish()
    .transform(value => value ?? []),
  is_enabled: flagSchema.default(true),
  is_coming_soon: flagSchema.default(false),
}

type RawModel = z.infer<z.ZodObject<typeof modelShape>>

/**
 * 48 of 921 catalog models (flux-schnell among them) list an `endpoint` that
 * is a 404; the route that answers is `/api/v1/<endpoint_url>`, so that wins.
 */
function runEndpoint(raw: RawModel): string {
  return raw.endpoint_url ? `/api/v1/${raw.endpoint_url}` : raw.endpoint
}

function toModel(raw: RawModel) {
  return {
    name: raw.name,
    description: raw.description,
    category: raw.category,
    family: raw.family,
    costUsd: raw.cost,
    dynamicPricing: raw.dynamic_pricing,
    endpoint: runEndpoint(raw),
    inputFields: raw.input_fields,
    requiredFields: raw.required_fields,
    enabled: raw.is_enabled,
    comingSoon: raw.is_coming_soon,
  }
}

export const muapiModelSchema = z.object(modelShape).transform(toModel)

export interface MuapiModel {
  name: string
  description: string
  category: string
  family: string
  costUsd: number
  dynamicPricing: boolean
  endpoint: string
  inputFields: string[]
  requiredFields: string[]
  enabled: boolean
  comingSoon: boolean
}

export const muapiModelListSchema = z
  .object({ models: z.array(muapiModelSchema) })
  .transform(({ models }): MuapiModel[] => models)

export const muapiModelDetailSchema = z
  .object({
    ...modelShape,
    input_schema: z
      .object({
        schemas: z
          .object({
            input_data: z
              .object({
                properties: z
                  .record(z.string(), z.record(z.string(), z.unknown()))
                  .nullish(),
                required: z.array(z.string()).nullish(),
              })
              .nullish(),
          })
          .nullish(),
      })
      .nullish(),
  })
  .transform(raw => ({
    ...toModel(raw),
    properties: raw.input_schema?.schemas?.input_data?.properties ?? {},
    required: raw.input_schema?.schemas?.input_data?.required ?? [],
  }))

export interface MuapiModelDetail extends MuapiModel {
  /** input_schema.schemas.input_data.properties, untouched. */
  properties: Record<string, Record<string, unknown>>
  required: string[]
}

export const muapiEstimateSchema = z
  .object({
    cost: z.number(),
    dynamic_pricing: z.boolean().nullish(),
  })
  .transform((raw): MuapiEstimate => ({
    costUsd: raw.cost,
    dynamicPricing: raw.dynamic_pricing ?? false,
  }))

export interface MuapiEstimate {
  costUsd: number
  dynamicPricing: boolean
}

export type MuapiStatus =
  'queued' | 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled'

/** Spellings MuAPI's docs and similar APIs use, folded onto `MuapiStatus`. */
const STATUS_ALIASES: Record<string, MuapiStatus> = {
  queued: 'queued',
  pending: 'pending',
  processing: 'processing',
  in_progress: 'processing',
  running: 'processing',
  completed: 'completed',
  complete: 'completed',
  succeeded: 'completed',
  success: 'completed',
  failed: 'failed',
  error: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
}

const statusSchema = z.string().transform((value, ctx): MuapiStatus => {
  const status = STATUS_ALIASES[value.trim().toLowerCase()]

  if (!status) {
    ctx.addIssue({ code: 'custom', message: `Unknown status "${value}"` })
    return z.NEVER
  }

  return status
})

export const muapiSubmitSchema = z
  .object({
    request_id: z.string().optional(),
    id: z.string().optional(),
    status: z.string().nullish(),
  })
  .transform((raw, ctx) => {
    const requestId = raw.request_id ?? raw.id

    if (!requestId) {
      ctx.addIssue({ code: 'custom', message: 'Missing request_id' })
      return z.NEVER
    }

    return { requestId, status: raw.status ?? 'queued' }
  })

const errorTextSchema = z
  .union([
    z.string(),
    z.object({ message: z.string() }).transform(value => value.message),
  ])
  .nullish()
  .transform(value => value ?? null)

export const muapiResultSchema = z
  .object({
    id: z.string().optional(),
    request_id: z.string().optional(),
    status: statusSchema,
    outputs: z
      .array(z.string())
      .nullish()
      .transform(value => value ?? []),
    error: errorTextSchema,
  })
  .transform((raw, ctx) => {
    const id = raw.id ?? raw.request_id

    if (!id) {
      ctx.addIssue({ code: 'custom', message: 'Missing id' })
      return z.NEVER
    }

    return { id, status: raw.status, outputs: raw.outputs, error: raw.error }
  })

export interface MuapiResult {
  id: string
  status: MuapiStatus
  outputs: string[]
  error: string | null
  /** The whole response, as MuAPI sent it. */
  raw: unknown
}

export const muapiUploadSchema = z
  .object({
    url: z.string().optional(),
    file_url: z.string().optional(),
  })
  .transform((raw, ctx) => {
    const url = raw.url ?? raw.file_url

    if (!url) {
      ctx.addIssue({ code: 'custom', message: 'Missing url' })
      return z.NEVER
    }

    return { url }
  })

export const muapiBalanceSchema = z
  .object({
    balance: z.coerce.number().optional(),
    balance_usd: z.coerce.number().optional(),
  })
  .transform((raw, ctx) => {
    const balanceUsd = raw.balance ?? raw.balance_usd

    if (balanceUsd === undefined || Number.isNaN(balanceUsd)) {
      ctx.addIssue({ code: 'custom', message: 'Missing balance' })
      return z.NEVER
    }

    return { balanceUsd }
  })
