export interface MuapiErrorOptions {
  status: number
  code?: string
  retryAfterMs?: number
  body?: unknown
}

/**
 * Every failure of a `MuapiClient` call: a non-2xx answer, a network error, a
 * timeout, a refused request or an answer that does not parse.
 *
 * `status` is the HTTP status, or 0 when no response arrived (network error,
 * timeout) or the request was refused before it was sent. `body` is the parsed
 * error payload with the API key scrubbed out; it is undefined when the body
 * was not JSON.
 */
export class MuapiError extends Error {
  readonly status: number
  readonly code?: string
  readonly retryAfterMs?: number
  readonly body?: unknown

  constructor(message: string, options: MuapiErrorOptions) {
    super(message)

    this.name = 'MuapiError'
    this.status = options.status
    this.code = options.code
    this.retryAfterMs = options.retryAfterMs
    this.body = options.body
  }
}
