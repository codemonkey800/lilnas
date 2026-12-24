// Recorded 2026-12-12 with curl from MuAPI's public endpoints (no key); the
// keyed ones (submit, result, upload, balance) on 2026-12-13 with a sandbox
// key, which returns mock outputs. The balance email is replaced. The
// `processing` result is synthetic: the sandbox finishes a job before the
// first poll, so a real one was never observed. Later tasks import these to
// build their own fakes.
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
  endpoint_url?: string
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
  'kling-4.0-long-image',
  'kling-v2.1-pro-i2v',
  'nano-banana-3-edit-cheap',
  'qwen2-1-image-to-image',
  'seedance-2-video-edit',
  'wan2.7-video-edit',
] as const

export type DetailFixtureName = (typeof DETAIL_FIXTURE_NAMES)[number]

/** GET /api/v1/models/{name}. The kling, nano-banana, qwen2-1 and seedance ones are from 2026-12-24. */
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

export interface RawMuapiCost {
  amount_usd: number
  amount_credits: number
  bonus_credits_used: number
  refunded: boolean
}

/** POST /api/v1/flux-schnell-image (the model's `endpoint_url`). */
export interface RawMuapiSubmit {
  request_id: string
  status: string
  cost: RawMuapiCost
}

/** GET /api/v1/predictions/{id}/result. Image models also send `images`. */
export interface RawMuapiResult {
  id: string
  status: string
  outputs: string[]
  images?: string[]
  cost: RawMuapiCost
}

export const submitResponse = load<RawMuapiSubmit>('submit-flux-schnell.json')

/** Synthetic, see the header: the sandbox never answers `processing`. */
export const resultProcessing = load<RawMuapiResult>(
  'result-processing.synthetic.json',
)

/** Sandbox image result: one avif URL on the CloudFront host. */
export const resultCompletedImage = load<RawMuapiResult>(
  'result-completed-image.json',
)

/** Sandbox video result: one mp4 URL on the CloudFront host. */
export const resultCompletedVideo = load<RawMuapiResult>(
  'result-completed-video.json',
)

/** 404 from GET /api/v1/predictions/nope/result. */
export const resultNotFoundBody = load<RawMuapiErrorBody>(
  'result-not-found.json',
)

/** POST /api/v1/upload_file. */
export const uploadResponse = load<{ url: string }>('upload.json')

/** GET /api/v1/account/balance, email replaced. */
export const balanceResponse = load<{
  balance: number
  bonus_balances: Record<string, number>
  topup_totals: Record<string, number>
  currency: string
  email: string
  web_safety_forced: boolean
}>('balance.json')
