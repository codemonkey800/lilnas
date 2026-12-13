import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MuapiClient,
  muapiOptionsFromEnv,
} from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import {
  muapiEstimateSchema,
  muapiModelDetailSchema,
  muapiModelListSchema,
} from 'src/generation/muapi/muapi.schemas'

import {
  balanceResponse,
  costCalcFailedBody,
  estimateResponse,
  forbiddenBody,
  modelDetailResponses,
  modelNotFoundBody,
  modelsResponse,
  resultCompletedImage,
  resultCompletedVideo,
  resultNotFoundBody,
  resultProcessing,
  submitResponse,
  uploadResponse,
} from './fixtures'

const KEY = 'sk-test-secret-key-123'
const BASE = 'https://api.muapi.test'

interface Call {
  url: string
  method: string | undefined
  headers: Record<string, string>
  body: BodyInit | null | undefined
}

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: init.headers,
  })
}

/** Replaces global.fetch with a stub that answers from `responses` in order. */
function stubFetch(...responses: Array<Response | Error>): Call[] {
  const calls: Call[] = []
  const queue = [...responses]

  global.fetch = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        headers: init?.headers as Record<string, string>,
        body: init?.body,
      })

      const next = queue.shift()
      if (!next) throw new Error('unexpected fetch')
      if (next instanceof Error) throw next

      return next
    },
  ) as typeof fetch

  return calls
}

function client(
  overrides: Partial<ConstructorParameters<typeof MuapiClient>[0]> = {},
) {
  return new MuapiClient({
    baseUrl: BASE,
    apiKey: KEY,
    sandbox: true,
    ...overrides,
  })
}

async function caught(promise: Promise<unknown>): Promise<MuapiError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof MuapiError) return err
    throw err
  }

  throw new Error('expected the call to reject')
}

describe('MuapiClient', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
  })

  describe('flags', () => {
    it('is configured only with a key', () => {
      expect(client().configured).toBe(true)
      expect(client({ apiKey: null }).configured).toBe(false)
    })

    it('reports the sandbox flag it was given', () => {
      expect(client({ sandbox: true }).sandbox).toBe(true)
      expect(client({ sandbox: false }).sandbox).toBe(false)
    })
  })

  describe('public methods', () => {
    it('lists models without sending the key', async () => {
      const calls = stubFetch(jsonResponse(modelsResponse))

      const models = await client().listModels()

      expect(calls).toHaveLength(1)
      expect(calls[0].url).toBe(`${BASE}/api/v1/models`)
      expect(calls[0].method).toBe('GET')
      expect(calls[0].headers).not.toHaveProperty('x-api-key')
      expect(models).toHaveLength(modelsResponse.models.length)
      expect(models.find(m => m.name === 'flux-schnell')).toMatchObject({
        category: 'Text to Image',
        family: 'flux',
        endpoint: '/api/v1/flux-schnell-image',
        costUsd: expect.any(Number),
        enabled: true,
        comingSoon: false,
      })
    })

    it('passes category and family as query parameters', async () => {
      const calls = stubFetch(jsonResponse(modelsResponse))

      await client().listModels({
        category: 'Video to Video',
        family: 'wan2.7',
      })

      expect(calls[0].url).toBe(
        `${BASE}/api/v1/models?category=Video+to+Video&family=wan2.7`,
      )
    })

    it('works on an unconfigured client', async () => {
      stubFetch(jsonResponse(modelsResponse))

      await expect(
        client({ apiKey: null }).listModels(),
      ).resolves.not.toHaveLength(0)
    })

    it('strips a trailing slash from the base URL', async () => {
      const calls = stubFetch(jsonResponse(modelsResponse))

      await client({ baseUrl: `${BASE}/` }).listModels()

      expect(calls[0].url).toBe(`${BASE}/api/v1/models`)
    })

    it('gets a model with its input schema', async () => {
      const calls = stubFetch(
        jsonResponse(modelDetailResponses['wan2.7-video-edit']),
      )

      const model = await client().getModel('wan2.7-video-edit')

      expect(calls[0].url).toBe(`${BASE}/api/v1/models/wan2.7-video-edit`)
      expect(calls[0].method).toBe('GET')
      expect(calls[0].headers).not.toHaveProperty('x-api-key')
      expect(model.name).toBe('wan2.7-video-edit')
      expect(model.required).toEqual(
        expect.arrayContaining(['prompt', 'video_url']),
      )
      expect(Object.keys(model.properties)).toEqual(
        expect.arrayContaining(['prompt', 'video_url']),
      )
    })

    it('encodes the model name in the path', async () => {
      const calls = stubFetch(
        jsonResponse(modelDetailResponses['flux-schnell']),
      )

      await client().getModel('a/b c')

      expect(calls[0].url).toBe(`${BASE}/api/v1/models/a%2Fb%20c`)
    })

    it('estimates a cost with the run body and no key', async () => {
      const calls = stubFetch(jsonResponse(estimateResponse))

      const estimate = await client().estimateCost('flux-schnell', {
        prompt: 'a cat',
      })

      expect(calls[0].url).toBe(
        `${BASE}/api/v1/models/flux-schnell/estimate-cost`,
      )
      expect(calls[0].method).toBe('POST')
      expect(calls[0].headers['content-type']).toBe('application/json')
      expect(calls[0].headers).not.toHaveProperty('x-api-key')
      expect(JSON.parse(calls[0].body as string)).toEqual({ prompt: 'a cat' })
      expect(estimate).toEqual({
        costUsd: estimateResponse.cost,
        dynamicPricing: true,
      })
    })
  })

  describe('keyed methods', () => {
    it('submits to the endpoint with the key', async () => {
      const calls = stubFetch(
        jsonResponse({ request_id: 'req-1', status: 'processing' }),
      )

      const result = await client().submit('/api/v1/flux-schnell-image', {
        prompt: 'a cat',
      })

      expect(calls[0].url).toBe(`${BASE}/api/v1/flux-schnell-image`)
      expect(calls[0].method).toBe('POST')
      expect(calls[0].headers['x-api-key']).toBe(KEY)
      expect(calls[0].headers['content-type']).toBe('application/json')
      expect(JSON.parse(calls[0].body as string)).toEqual({ prompt: 'a cat' })
      expect(result).toEqual({ requestId: 'req-1', status: 'processing' })
    })

    it('reads a finished result and keeps the raw response', async () => {
      const raw = {
        id: 'req-1',
        status: 'completed',
        outputs: ['https://cdn.muapi.test/out.png'],
        error: null,
        urls: { get: 'https://api.muapi.test/x' },
        created_at: '2026-12-12T00:00:00Z',
        has_nsfw_contents: [false],
      }
      const calls = stubFetch(jsonResponse(raw))

      const result = await client().getResult('req-1')

      expect(calls[0].url).toBe(`${BASE}/api/v1/predictions/req-1/result`)
      expect(calls[0].method).toBe('GET')
      expect(calls[0].headers['x-api-key']).toBe(KEY)
      expect(result).toEqual({
        id: 'req-1',
        status: 'completed',
        outputs: ['https://cdn.muapi.test/out.png'],
        error: null,
        raw,
      })
    })

    it('reads a failed result with its error', async () => {
      stubFetch(
        jsonResponse({
          id: 'req-2',
          status: 'failed',
          outputs: [],
          error: 'boom',
        }),
      )

      await expect(client().getResult('req-2')).resolves.toMatchObject({
        status: 'failed',
        outputs: [],
        error: 'boom',
      })
    })

    it('rejects a result with a status it does not know', async () => {
      stubFetch(jsonResponse({ id: 'req-3', status: 'melting' }))

      const err = await caught(client().getResult('req-3'))

      expect(err.code).toBe('INVALID_RESPONSE')
    })

    it('uploads a file as multipart field "file" with the key', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'muapi-upload-'))

      try {
        const path = join(dir, 'in.png')
        await writeFile(path, Buffer.from([1, 2, 3, 4]))
        const calls = stubFetch(
          jsonResponse({ url: 'https://cdn.muapi.test/u/in.png' }),
        )

        const result = await client().uploadFile({
          path,
          filename: 'photo.png',
          contentType: 'image/png',
        })

        expect(calls[0].url).toBe(`${BASE}/api/v1/upload_file`)
        expect(calls[0].method).toBe('POST')
        expect(calls[0].headers['x-api-key']).toBe(KEY)
        // fetch adds the multipart boundary itself.
        expect(calls[0].headers).not.toHaveProperty('content-type')
        const file = (calls[0].body as FormData).get('file') as File
        expect(file.name).toBe('photo.png')
        expect(file.type).toBe('image/png')
        expect(file.size).toBe(4)
        expect(result).toEqual({ url: 'https://cdn.muapi.test/u/in.png' })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('fails an upload of a file it cannot read, without a request', async () => {
      const calls = stubFetch()

      const err = await caught(
        client().uploadFile({
          path: '/nonexistent/muapi/file.png',
          filename: 'file.png',
          contentType: 'image/png',
        }),
      )

      expect(err.code).toBe('FILE_UNREADABLE')
      expect(calls).toHaveLength(0)
    })

    it('gets the balance with the key', async () => {
      const calls = stubFetch(jsonResponse({ balance: 12.5 }))

      const balance = await client().getBalance()

      expect(calls[0].url).toBe(`${BASE}/api/v1/account/balance`)
      expect(calls[0].method).toBe('GET')
      expect(calls[0].headers['x-api-key']).toBe(KEY)
      expect(balance).toEqual({ balanceUsd: 12.5 })
    })
  })

  describe('submit endpoint validation', () => {
    it.each([
      'https://evil.test/api/v1/flux-schnell',
      '//evil.test/api/v1/x',
      '/api/v1/',
      '/api/v1/a/b/c',
      '/api/v1/../admin',
      '/api/v1/a/..',
      '/api/v1/./a',
      '/api/v2/flux-schnell',
      '/api/v1/x?y=1',
      '/api/v1/x#y',
      'api/v1/flux-schnell',
      '',
    ])('refuses %j before any request', async endpoint => {
      const calls = stubFetch()

      const err = await caught(client().submit(endpoint, {}))

      expect(err.code).toBe('INVALID_ENDPOINT')
      expect(err.status).toBe(0)
      expect(calls).toHaveLength(0)
    })

    it.each([
      '/api/v1/flux-schnell',
      '/api/v1/wan2.7-video-edit',
      '/api/v1/a_b-C.1',
      '/api/v1/mmaudio-v2/text-to-audio',
      '/api/v1/flux-schnell-image',
    ])('accepts %s', async endpoint => {
      const calls = stubFetch(
        jsonResponse({ request_id: 'r', status: 'queued' }),
      )

      await client().submit(endpoint, {})

      expect(calls[0].url).toBe(`${BASE}${endpoint}`)
    })
  })

  describe('unconfigured client', () => {
    it.each([
      ['submit', (c: MuapiClient) => c.submit('/api/v1/flux-schnell', {})],
      ['getResult', (c: MuapiClient) => c.getResult('r')],
      [
        'uploadFile',
        (c: MuapiClient) =>
          c.uploadFile({ path: '/x', filename: 'x', contentType: 'image/png' }),
      ],
      ['getBalance', (c: MuapiClient) => c.getBalance()],
    ])('%s throws NOT_CONFIGURED without a request', async (_name, call) => {
      const calls = stubFetch()

      const err = await caught(call(client({ apiKey: null })))

      expect(err.code).toBe('NOT_CONFIGURED')
      expect(err.status).toBe(0)
      expect(calls).toHaveLength(0)
    })
  })

  describe('errors', () => {
    it('reads the nested { detail: { error } } shape', async () => {
      stubFetch(jsonResponse(modelNotFoundBody, { status: 404 }))

      const err = await caught(client().getModel('nope-nope'))

      expect(err).toBeInstanceOf(MuapiError)
      expect(err.status).toBe(404)
      expect(err.code).toBe('MODEL_NOT_FOUND')
      expect(err.message).toContain('Unknown model: nope-nope')
      expect(err.body).toEqual(modelNotFoundBody)
    })

    it('reads COST_CALC_FAILED from an estimate', async () => {
      stubFetch(jsonResponse(costCalcFailedBody, { status: 400 }))

      const err = await caught(client().estimateCost('wan2.2-5b-fast-t2v', {}))

      expect(err.status).toBe(400)
      expect(err.code).toBe('COST_CALC_FAILED')
    })

    it('reads the { detail, error } shape of a 403', async () => {
      stubFetch(jsonResponse(forbiddenBody, { status: 403 }))

      const err = await caught(client().getBalance())

      expect(err.status).toBe(403)
      expect(err.code).toBe('FORBIDDEN')
      expect(err.message).toContain('Not authorized')
    })

    it('uses a plain string detail as the message', async () => {
      stubFetch(jsonResponse({ detail: 'Not Found' }, { status: 404 }))

      const err = await caught(client().getModel('x'))

      expect(err.code).toBeUndefined()
      expect(err.message).toContain('Not Found')
    })

    it('leaves code undefined for a body that is not JSON', async () => {
      stubFetch(
        new Response('<html>Bad gateway</html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        }),
      )

      const err = await caught(client().getBalance())

      expect(err.status).toBe(502)
      expect(err.code).toBeUndefined()
      expect(err.body).toBeUndefined()
    })

    it('reads Retry-After in seconds on a 429', async () => {
      stubFetch(
        jsonResponse(
          { detail: 'slow down' },
          { status: 429, headers: { 'retry-after': '7' } },
        ),
      )

      const err = await caught(client().getResult('r'))

      expect(err.status).toBe(429)
      expect(err.retryAfterMs).toBe(7000)
    })

    it('reads Retry-After as an HTTP date on a 429', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-12T12:00:00Z') })

      try {
        stubFetch(
          jsonResponse(
            { detail: 'slow down' },
            {
              status: 429,
              headers: { 'retry-after': 'Sat, 12 Dec 2026 12:00:30 GMT' },
            },
          ),
        )

        const err = await caught(client().getResult('r'))

        expect(err.retryAfterMs).toBe(30_000)
      } finally {
        jest.useRealTimers()
      }
    })

    it('leaves retryAfterMs undefined for a past date, junk or a missing header', async () => {
      stubFetch(
        jsonResponse(
          {},
          {
            status: 429,
            headers: { 'retry-after': 'Mon, 01 Jan 2001 00:00:00 GMT' },
          },
        ),
        jsonResponse({}, { status: 429, headers: { 'retry-after': 'soon' } }),
        jsonResponse({}, { status: 429 }),
      )

      expect((await caught(client().getResult('r'))).retryAfterMs).toBe(0)
      expect(
        (await caught(client().getResult('r'))).retryAfterMs,
      ).toBeUndefined()
      expect(
        (await caught(client().getResult('r'))).retryAfterMs,
      ).toBeUndefined()
    })

    it('ignores Retry-After on other statuses', async () => {
      stubFetch(
        jsonResponse({}, { status: 500, headers: { 'retry-after': '5' } }),
      )

      expect(
        (await caught(client().getResult('r'))).retryAfterMs,
      ).toBeUndefined()
    })

    it('turns a network error into a MuapiError with status 0', async () => {
      stubFetch(new TypeError('fetch failed'))

      const err = await caught(client().listModels())

      expect(err.status).toBe(0)
      expect(err.code).toBe('NETWORK_ERROR')
      expect(err.message).toContain('fetch failed')
    })

    it('turns a timeout into a MuapiError with status 0', async () => {
      global.fetch = jest.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(init.signal?.reason),
            )
          }),
      ) as typeof fetch

      const err = await caught(client({ timeoutMs: 20 }).listModels())

      expect(err.status).toBe(0)
      expect(err.code).toBe('TIMEOUT')
      expect(err.message).toContain('timed out after 20ms')
    })

    it('rejects a 2xx body that is not JSON', async () => {
      stubFetch(new Response('ok', { status: 200 }))

      const err = await caught(client().listModels())

      expect(err.code).toBe('INVALID_RESPONSE')
    })

    it('rejects a 2xx body that does not match the schema', async () => {
      stubFetch(jsonResponse({ models: [{ name: 'x' }] }))

      const err = await caught(client().listModels())

      expect(err.code).toBe('INVALID_RESPONSE')
    })

    it('never puts the key in an error message or body', async () => {
      stubFetch(
        jsonResponse(
          {
            detail: { error: { code: 'BAD', message: `bad key ${KEY}` } },
            echo: KEY,
          },
          { status: 401 },
        ),
        new TypeError(`connect failed for ${KEY}`),
      )

      const http = await caught(client().getBalance())
      const network = await caught(client().getBalance())

      for (const err of [http, network]) {
        expect(err.message).not.toContain(KEY)
        expect(JSON.stringify(err.body ?? null)).not.toContain(KEY)
      }
    })
  })

  describe('muapiOptionsFromEnv', () => {
    const LIVE = 'live-key'
    const SANDBOX = 'sandbox-key'

    it.each([
      // [NODE_ENV, MUAPI_USE_LIVE_KEY, expected key, expected sandbox]
      ['production', undefined, LIVE, false],
      ['production', 'true', LIVE, false],
      ['production', 'false', LIVE, false],
      ['development', undefined, SANDBOX, true],
      ['development', 'false', SANDBOX, true],
      ['development', 'true', LIVE, false],
      ['test', undefined, SANDBOX, true],
      [undefined, undefined, SANDBOX, true],
      [undefined, 'true', LIVE, false],
    ] as const)(
      'NODE_ENV=%s MUAPI_USE_LIVE_KEY=%s reads %s',
      (nodeEnv, useLive, key, sandbox) => {
        const options = muapiOptionsFromEnv({
          NODE_ENV: nodeEnv,
          MUAPI_USE_LIVE_KEY: useLive,
          MUAPI_API_KEY: LIVE,
          MUAPI_SANDBOX_API_KEY: SANDBOX,
        })

        expect(options.apiKey).toBe(key)
        expect(options.sandbox).toBe(sandbox)
      },
    )

    it('gives a null key, never an error, when the variable is missing', () => {
      expect(
        muapiOptionsFromEnv({
          NODE_ENV: 'production',
          MUAPI_SANDBOX_API_KEY: SANDBOX,
        }),
      ).toMatchObject({ apiKey: null, sandbox: false })
      expect(
        muapiOptionsFromEnv({ NODE_ENV: 'development', MUAPI_API_KEY: LIVE }),
      ).toMatchObject({ apiKey: null, sandbox: true })
      expect(muapiOptionsFromEnv({})).toMatchObject({
        apiKey: null,
        sandbox: true,
      })
    })

    it('treats an empty variable as missing', () => {
      expect(
        muapiOptionsFromEnv({ NODE_ENV: 'production', MUAPI_API_KEY: '' })
          .apiKey,
      ).toBeNull()
    })

    it('defaults the base URL and strips a trailing slash', () => {
      expect(muapiOptionsFromEnv({}).baseUrl).toBe('https://api.muapi.ai')
      expect(
        muapiOptionsFromEnv({ MUAPI_BASE_URL: 'https://muapi.test/' }).baseUrl,
      ).toBe('https://muapi.test')
    })

    it('reads process.env by default', () => {
      const saved = { ...process.env }

      try {
        process.env = {
          ...saved,
          NODE_ENV: 'development',
          MUAPI_SANDBOX_API_KEY: SANDBOX,
        }
        delete process.env.MUAPI_USE_LIVE_KEY

        expect(muapiOptionsFromEnv()).toMatchObject({
          apiKey: SANDBOX,
          sandbox: true,
        })
      } finally {
        process.env = saved
      }
    })
  })

  describe('fixtures', () => {
    it('parse the model list with the schemas', () => {
      const models = muapiModelListSchema.parse(modelsResponse)

      expect(models.length).toBeGreaterThanOrEqual(30)
      expect(models.some(m => m.comingSoon)).toBe(true)
    })

    it('hold the models and categories the plan needs', () => {
      const models = muapiModelListSchema.parse(modelsResponse)
      const names = new Set(models.map(m => m.name))

      for (const name of [
        'happywan-prime-video-edit',
        'happy-horse-1.1-video-edit',
        'wan2.7-video-edit',
        'flux-schnell',
        'z-image-turbo',
        'flux-2-klein-4b-turbo-edit',
        'wan2.2-5b-fast-t2v',
        'seedance-pro-i2v-fast',
      ]) {
        expect(names).toContain(name)
      }

      for (const category of [
        'Text to Image',
        'Image to Image',
        'Text to Video',
        'Image to Video',
        'Video to Video',
      ]) {
        const inCategory = models.filter(m => m.category === category)
        const families = inCategory.map(m => m.family)

        expect(inCategory.length).toBeGreaterThanOrEqual(5)
        expect(families.length).toBeGreaterThan(new Set(families).size)
      }

      expect(new Set(models.map(m => m.category)).size).toBeGreaterThanOrEqual(
        7,
      )
    })

    it.each(Object.entries(modelDetailResponses))(
      'parse the %s detail',
      (name, body) => {
        const model = muapiModelDetailSchema.parse(body)

        expect(model.name).toBe(name)
        expect(model.endpoint).toBe(`/api/v1/${body.endpoint_url}`)
        expect(Object.keys(model.properties).length).toBeGreaterThan(0)
        expect(model.required.length).toBeGreaterThan(0)
      },
    )

    it('parse the estimate', () => {
      expect(muapiEstimateSchema.parse(estimateResponse)).toEqual({
        costUsd: 0.003,
        dynamicPricing: true,
      })
    })

    it('uses endpoint_url, not the 404 endpoint, for flux-schnell', () => {
      const raw = modelDetailResponses['flux-schnell']

      expect(raw.endpoint).toBe('/api/v1/flux-schnell')
      expect(muapiModelDetailSchema.parse(raw).endpoint).toBe(
        '/api/v1/flux-schnell-image',
      )
    })

    it('falls back to endpoint when a model has no endpoint_url', () => {
      const raw = { ...modelDetailResponses['flux-schnell'] }
      delete raw.endpoint_url

      expect(muapiModelDetailSchema.parse(raw).endpoint).toBe(
        '/api/v1/flux-schnell',
      )
    })

    it('parse the recorded sandbox submit', async () => {
      stubFetch(jsonResponse(submitResponse))

      expect(
        await client().submit('/api/v1/flux-schnell-image', { prompt: 'x' }),
      ).toEqual({ requestId: submitResponse.request_id, status: 'processing' })
    })

    it.each([
      ['processing', resultProcessing, []],
      ['completed image', resultCompletedImage, resultCompletedImage.outputs],
      ['completed video', resultCompletedVideo, resultCompletedVideo.outputs],
    ])('parse the recorded %s result', async (_name, body, outputs) => {
      stubFetch(jsonResponse(body))

      const result = await client().getResult(body.id)

      expect(result).toMatchObject({
        id: body.id,
        status: body.status,
        outputs,
        error: null,
        raw: body,
      })
    })

    it('keeps the https outputs of completed sandbox results', () => {
      for (const body of [resultCompletedImage, resultCompletedVideo]) {
        expect(body.outputs.length).toBeGreaterThan(0)
        for (const url of body.outputs) expect(url).toMatch(/^https:\/\//)
      }
    })

    it('parse the recorded upload and balance', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'muapi-fixture-'))
      const path = join(dir, 'a.png')
      await writeFile(path, Buffer.from([1, 2, 3]))

      try {
        stubFetch(jsonResponse(uploadResponse), jsonResponse(balanceResponse))

        expect(
          await client().uploadFile({
            path,
            filename: 'a.png',
            contentType: 'image/png',
          }),
        ).toEqual({ url: uploadResponse.url })
        expect(await client().getBalance()).toEqual({
          balanceUsd: balanceResponse.balance,
        })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('turn the recorded 403 and result 404 into MuapiErrors', async () => {
      stubFetch(
        jsonResponse(forbiddenBody, { status: 403 }),
        jsonResponse(resultNotFoundBody, { status: 404 }),
      )

      const wrongKey = await caught(client().getResult('r'))
      const unknown = await caught(client().getResult('nope'))

      expect(wrongKey).toMatchObject({ status: 403, code: 'FORBIDDEN' })
      expect(unknown).toMatchObject({
        status: 404,
        code: 'REQUEST_NOT_FOUND',
      })
    })
  })
})
