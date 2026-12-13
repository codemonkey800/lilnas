import { readFile } from 'node:fs/promises'

import { z } from 'zod'

import { EnvKeys } from 'src/env'

import { MuapiError } from './muapi.errors'
import {
  muapiBalanceSchema,
  MuapiEstimate,
  muapiEstimateSchema,
  MuapiModel,
  MuapiModelDetail,
  muapiModelDetailSchema,
  muapiModelListSchema,
  MuapiResult,
  muapiResultSchema,
  muapiSubmitSchema,
  muapiUploadSchema,
} from './muapi.schemas'

export const MUAPI_DEFAULT_BASE_URL = 'https://api.muapi.ai'

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000

/**
 * Run endpoints MuAPI lists, `/api/v1/<slug>`; anything else is refused. Two
 * models (mmaudio-v2) have one more segment: `/api/v1/mmaudio-v2/text-to-audio`.
 */
const SEGMENT = '(?!\\.{1,2}(?:/|$))[A-Za-z0-9._-]+'
const ENDPOINT_PATTERN = new RegExp(`^/api/v1/${SEGMENT}(?:/${SEGMENT})?$`)

export interface MuapiClientOptions {
  /** Default https://api.muapi.ai. */
  baseUrl: string
  /** null: only the public methods work. */
  apiKey: string | null
  /** True when `apiKey` is a sandbox key. */
  sandbox: boolean
  /** Default 15_000; `uploadFile` defaults to 120_000. */
  timeoutMs?: number
}

interface RequestOptions {
  method: 'GET' | 'POST'
  path: string
  /** Sends the API key. */
  keyed?: boolean
  json?: unknown
  form?: FormData
  timeoutMs: number
}

/**
 * The only code in tdr-bot that talks to MuAPI. No retries: every non-2xx,
 * network error and timeout becomes a `MuapiError` and the caller decides.
 * The key is sent as `x-api-key` by the keyed methods only, and is scrubbed
 * from every error message and body.
 */
export class MuapiClient {
  readonly configured: boolean
  readonly sandbox: boolean

  private readonly baseUrl: string
  private readonly apiKey: string | null
  private readonly timeoutMs: number | undefined

  constructor(options: MuapiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.configured = options.apiKey !== null
    this.sandbox = options.sandbox
    this.timeoutMs = options.timeoutMs
  }

  async listModels(filter?: {
    category?: string
    family?: string
  }): Promise<MuapiModel[]> {
    const query = new URLSearchParams()

    if (filter?.category) query.set('category', filter.category)
    if (filter?.family) query.set('family', filter.family)

    const suffix = query.size > 0 ? `?${query.toString()}` : ''

    return this.parse(
      muapiModelListSchema,
      await this.request({
        method: 'GET',
        path: `/api/v1/models${suffix}`,
        timeoutMs: this.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      }),
      'model list',
    )
  }

  async getModel(name: string): Promise<MuapiModelDetail> {
    return this.parse(
      muapiModelDetailSchema,
      await this.request({
        method: 'GET',
        path: `/api/v1/models/${encodeURIComponent(name)}`,
        timeoutMs: this.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      }),
      'model detail',
    )
  }

  async estimateCost(
    name: string,
    body: Record<string, unknown>,
  ): Promise<MuapiEstimate> {
    return this.parse(
      muapiEstimateSchema,
      await this.request({
        method: 'POST',
        path: `/api/v1/models/${encodeURIComponent(name)}/estimate-cost`,
        json: body,
        timeoutMs: this.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      }),
      'cost estimate',
    )
  }

  async submit(
    endpoint: string,
    body: Record<string, unknown>,
  ): Promise<{ requestId: string; status: string }> {
    this.requireKey()

    if (!ENDPOINT_PATTERN.test(endpoint)) {
      throw new MuapiError(`Refusing to submit to endpoint "${endpoint}"`, {
        status: 0,
        code: 'INVALID_ENDPOINT',
      })
    }

    return this.parse(
      muapiSubmitSchema,
      await this.request({
        method: 'POST',
        path: endpoint,
        keyed: true,
        json: body,
        timeoutMs: this.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      }),
      'submit response',
    )
  }

  async getResult(requestId: string): Promise<MuapiResult> {
    this.requireKey()

    const raw = await this.request({
      method: 'GET',
      path: `/api/v1/predictions/${encodeURIComponent(requestId)}/result`,
      keyed: true,
      timeoutMs: this.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    })

    return { ...this.parse(muapiResultSchema, raw, 'result'), raw }
  }

  async uploadFile(file: {
    path: string
    filename: string
    contentType: string
  }): Promise<{ url: string }> {
    this.requireKey()

    let bytes: Buffer
    try {
      bytes = await readFile(file.path)
    } catch {
      throw new MuapiError(`Could not read ${file.filename} for upload`, {
        status: 0,
        code: 'FILE_UNREADABLE',
      })
    }

    const form = new FormData()
    form.append(
      'file',
      new Blob([new Uint8Array(bytes)], { type: file.contentType }),
      file.filename,
    )

    return this.parse(
      muapiUploadSchema,
      await this.request({
        method: 'POST',
        path: '/api/v1/upload_file',
        keyed: true,
        form,
        timeoutMs: this.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS,
      }),
      'upload response',
    )
  }

  async getBalance(): Promise<{ balanceUsd: number }> {
    this.requireKey()

    return this.parse(
      muapiBalanceSchema,
      await this.request({
        method: 'GET',
        path: '/api/v1/account/balance',
        keyed: true,
        timeoutMs: this.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      }),
      'balance',
    )
  }

  private requireKey(): void {
    if (!this.configured) {
      throw new MuapiError('MuAPI is not configured: no API key', {
        status: 0,
        code: 'NOT_CONFIGURED',
      })
    }
  }

  private parse<T>(schema: z.ZodType<T>, raw: unknown, what: string): T {
    const parsed = schema.safeParse(raw)

    if (!parsed.success) {
      throw new MuapiError(
        `MuAPI ${what} did not match the expected shape: ${z.prettifyError(parsed.error)}`,
        { status: 200, code: 'INVALID_RESPONSE' },
      )
    }

    return parsed.data
  }

  private async request(options: RequestOptions): Promise<unknown> {
    const { method, path, keyed, json, form, timeoutMs } = options
    const label = `${method} ${path.split('?')[0]}`

    const headers: Record<string, string> = { accept: 'application/json' }
    if (keyed && this.apiKey) headers['x-api-key'] = this.apiKey

    let body: string | FormData | undefined
    if (form) {
      // fetch sets the multipart content-type, boundary included.
      body = form
    } else if (json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(json)
    }

    let response: Response
    let text: string
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      })
      text = await response.text()
    } catch (err) {
      const timedOut = isNamed(err, 'TimeoutError')
      const reason = this.redact(err instanceof Error ? err.message : '')

      throw new MuapiError(
        timedOut
          ? `MuAPI ${label} timed out after ${timeoutMs}ms`
          : `MuAPI ${label} failed: ${reason || 'network error'}`,
        { status: 0, code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR' },
      )
    }

    const parsed = this.parseJson(this.redact(text))

    if (!response.ok) {
      const { code, message } = readErrorBody(parsed)

      throw new MuapiError(
        `MuAPI ${label} failed with ${response.status}${message ? `: ${message}` : ''}`,
        {
          status: response.status,
          code,
          retryAfterMs:
            response.status === 429
              ? parseRetryAfter(response.headers.get('retry-after'))
              : undefined,
          body: parsed,
        },
      )
    }

    if (parsed === undefined) {
      throw new MuapiError(`MuAPI ${label} returned a body that is not JSON`, {
        status: response.status,
        code: 'INVALID_RESPONSE',
      })
    }

    return parsed
  }

  private parseJson(text: string): unknown {
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }

  /** Strips the key from text that came off the wire or out of an Error. */
  private redact(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join('[redacted]') : text
  }
}

interface ErrorFields {
  code?: string
  message?: string
}

/**
 * MuAPI has two error shapes: `{ detail: { error: { code, message } } }`
 * (model lookups, cost estimates) and `{ detail: string, error: { code,
 * message } }` (auth). A body that is neither leaves both undefined.
 */
function readErrorBody(body: unknown): ErrorFields {
  if (!isRecord(body)) return {}

  const detail = body.detail
  const candidates = [isRecord(detail) ? detail.error : undefined, body.error]

  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue

    return {
      code: typeof candidate.code === 'string' ? candidate.code : undefined,
      message:
        typeof candidate.message === 'string' ? candidate.message : undefined,
    }
  }

  return { message: typeof detail === 'string' ? detail : undefined }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `Retry-After` is a number of seconds or an HTTP date; returns ms. */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined

  const value = header.trim()

  if (/^\d+(\.\d+)?$/.test(value)) {
    return Math.round(Number(value) * 1000)
  }

  const date = Date.parse(value)

  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

/**
 * Client options from the environment. Production (or MUAPI_USE_LIVE_KEY=true)
 * uses the live MUAPI_API_KEY; everything else uses MUAPI_SANDBOX_API_KEY. A
 * missing key gives `apiKey: null`; this never throws.
 */
export function muapiOptionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): MuapiClientOptions {
  const live =
    env[EnvKeys.NODE_ENV] === 'production' ||
    env[EnvKeys.MUAPI_USE_LIVE_KEY] === 'true'

  const key = env[live ? EnvKeys.MUAPI_API_KEY : EnvKeys.MUAPI_SANDBOX_API_KEY]
  const baseUrl = env[EnvKeys.MUAPI_BASE_URL]?.trim()

  return {
    baseUrl: (baseUrl || MUAPI_DEFAULT_BASE_URL).replace(/\/+$/, ''),
    apiKey: key?.trim() ? key.trim() : null,
    sandbox: !live,
  }
}

/** `AbortSignal.timeout` rejects with a DOMException, which is not always `instanceof Error`. */
function isNamed(err: unknown, name: string): boolean {
  return isRecord(err) && err.name === name
}
