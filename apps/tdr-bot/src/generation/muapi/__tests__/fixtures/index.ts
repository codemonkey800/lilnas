// Recorded 2026-12-12 with curl from MuAPI's public endpoints (no key).
// Later tasks import these to build their own fakes.
//
// The JSON is read from disk rather than imported: tsconfig `include` lists
// only .ts/.tsx, so a JSON import fails type-check (TS6307).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** A model as the catalog and the detail endpoint send it. */
export interface RawMuapiModel {
  name: string
  description: string
  category: string
  family: string
  cost: number
  dynamic_pricing: boolean
  endpoint: string
  input_fields: string[]
  required_fields: string[]
  is_enabled: 0 | 1
  is_coming_soon: boolean
  [key: string]: unknown
}

export interface RawMuapiModelDetail extends RawMuapiModel {
  input_schema: {
    schemas: {
      input_data: {
        properties: Record<string, Record<string, unknown>>
        required: string[]
      }
    }
  }
}

export interface RawMuapiModelList {
  models: RawMuapiModel[]
  total: number
  currency: string
}

export interface RawMuapiEstimate {
  model: string
  cost: number
  original_cost: number | null
  currency: string
  dynamic_pricing: boolean
  cost_strategy: string
}

/** `{ detail: { error } }` and `{ detail, error }` bodies. */
export interface RawMuapiErrorBody {
  detail: string | { error: { code: string; message: string } }
  error?: { code: string; message: string }
}

function load<T>(file: string): T {
  return JSON.parse(readFileSync(join(__dirname, file), 'utf8')) as T
}

/** GET /api/v1/models, cut down to 37 models across the catalog. */
export const modelsResponse = load<RawMuapiModelList>('models.json')

export const DETAIL_FIXTURE_NAMES = [
  'flux-2-klein-4b-turbo-edit',
  'flux-schnell',
  'happy-horse-1.1-video-edit',
  'happywan-prime-video-edit',
  'wan2.7-video-edit',
] as const

export type DetailFixtureName = (typeof DETAIL_FIXTURE_NAMES)[number]

/** GET /api/v1/models/{name} for the models later tasks edit with. */
export const modelDetailResponses = Object.fromEntries(
  DETAIL_FIXTURE_NAMES.map(name => [
    name,
    load<RawMuapiModelDetail>(`model-${name}.json`),
  ]),
) as Record<DetailFixtureName, RawMuapiModelDetail>

/** POST /api/v1/models/flux-schnell/estimate-cost. */
export const estimateResponse = load<RawMuapiEstimate>(
  'estimate-flux-schnell.json',
)

/** 404 from GET /api/v1/models/nope-nope. */
export const modelNotFoundBody = load<RawMuapiErrorBody>(
  'error-model-not-found.json',
)

/** 400 from estimate-cost on wan2.2-5b-fast-t2v without `resolution`. */
export const costCalcFailedBody = load<RawMuapiErrorBody>(
  'error-cost-calc-failed.json',
)

/** 403 from a keyed endpoint with a missing or bad key. */
export const forbiddenBody = load<RawMuapiErrorBody>('error-forbidden.json')
