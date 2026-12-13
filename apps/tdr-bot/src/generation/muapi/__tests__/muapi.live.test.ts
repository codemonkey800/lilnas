import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { config } from 'dotenv'

import {
  MUAPI_DEFAULT_BASE_URL,
  MuapiClient,
} from 'src/generation/muapi/muapi.client'
import { MuapiError } from 'src/generation/muapi/muapi.errors'
import { MuapiResult } from 'src/generation/muapi/muapi.schemas'

config({ quiet: true })

const sandboxKey = process.env.MUAPI_SANDBOX_API_KEY

const liveEnabled = process.env.MUAPI_LIVE === '1' && Boolean(sandboxKey)

/** `describe` when MUAPI_LIVE=1 and a sandbox key is set, `describe.skip` otherwise. */
const describeLive = liveEnabled ? describe : describe.skip

const POLL_INTERVAL_MS = 2_000
const POLL_DEADLINE_MS = 120_000
const JOB_TIMEOUT_MS = POLL_DEADLINE_MS + 30_000

/** 1x1 transparent PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function sandboxClient(apiKey: string | null = sandboxKey ?? null) {
  return new MuapiClient({
    baseUrl: MUAPI_DEFAULT_BASE_URL,
    apiKey,
    sandbox: true,
  })
}

async function pollUntilDone(
  client: MuapiClient,
  requestId: string,
): Promise<MuapiResult> {
  const deadline = Date.now() + POLL_DEADLINE_MS

  for (;;) {
    const result = await client.getResult(requestId)

    if (result.status === 'completed' || result.status === 'failed') {
      return result
    }

    if (Date.now() > deadline) {
      throw new Error(`Job ${requestId} still ${result.status} after 2 minutes`)
    }

    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
  }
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

describeLive('MuapiClient against the sandbox', () => {
  const client = sandboxClient()

  describe('catalog', () => {
    it('lists several hundred models and every one parses', async () => {
      const models = await client.listModels()

      expect(models.length).toBeGreaterThan(300)
      expect(
        models.every(m => m.name && m.endpoint.startsWith('/api/v1/')),
      ).toBe(true)
    })

    it('narrows the list with a category filter', async () => {
      const all = await client.listModels()
      const images = await client.listModels({ category: 'Text to Image' })

      expect(images.length).toBeGreaterThan(0)
      expect(images.length).toBeLessThan(all.length)
      expect(images.every(m => m.category === 'Text to Image')).toBe(true)
    })

    it.each(['flux-schnell', 'happywan-prime-video-edit'])(
      'parses the %s detail',
      async name => {
        const model = await client.getModel(name)

        expect(model.name).toBe(name)
        expect(model.required.length).toBeGreaterThan(0)
        expect(Object.keys(model.properties).length).toBeGreaterThan(0)
      },
    )

    it('throws MODEL_NOT_FOUND for an unknown model', async () => {
      const err = await caught(client.getModel('no-such-model-xyz'))

      expect(err).toMatchObject({ status: 404, code: 'MODEL_NOT_FOUND' })
    })
  })

  describe('estimateCost', () => {
    it('prices a flux-schnell image', async () => {
      const estimate = await client.estimateCost('flux-schnell', {
        prompt: 'a red fox',
        width: 512,
        height: 512,
        num_images: 1,
      })

      expect(estimate.costUsd).toBeGreaterThan(0)
    })

    it('prices a longer video edit higher', async () => {
      const body = {
        prompt: 'make it rain',
        video_url: 'https://example.com/clip.mp4',
      }
      const short = await client.estimateCost('happywan-prime-video-edit', {
        ...body,
        duration: 5,
      })
      const long = await client.estimateCost('happywan-prime-video-edit', {
        ...body,
        duration: 30,
      })

      expect(short.costUsd).toBeGreaterThan(0)
      expect(long.costUsd).toBeGreaterThan(short.costUsd)
    })
  })

  describe('jobs', () => {
    it(
      'runs flux-schnell to completion with an https output',
      async () => {
        const { endpoint } = await client.getModel('flux-schnell')
        const submitted = await client.submit(endpoint, {
          prompt: 'a red fox',
          width: 512,
          height: 512,
          num_images: 1,
        })

        expect(submitted.requestId).toBeTruthy()

        const result = await pollUntilDone(client, submitted.requestId)

        expect(result.status).toBe('completed')
        expect(result.outputs.length).toBeGreaterThan(0)
        expect(result.outputs[0]).toMatch(/^https:\/\//)
      },
      JOB_TIMEOUT_MS,
    )

    it(
      'runs a video model to completion with an https output',
      async () => {
        const { endpoint } = await client.getModel('wan2.2-5b-fast-t2v')
        const submitted = await client.submit(endpoint, {
          prompt: 'a fox running through snow',
          resolution: '480p',
        })

        const result = await pollUntilDone(client, submitted.requestId)

        expect(result.status).toBe('completed')
        expect(result.outputs.length).toBeGreaterThan(0)
        expect(result.outputs[0]).toMatch(/^https:\/\//)
      },
      JOB_TIMEOUT_MS,
    )

    it('refuses an unknown request id with REQUEST_NOT_FOUND', async () => {
      const err = await caught(client.getResult('no-such-request'))

      expect(err).toMatchObject({ status: 404, code: 'REQUEST_NOT_FOUND' })
    })
  })

  describe('account', () => {
    it('uploads a small PNG and gets an https URL', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'muapi-live-'))

      try {
        const path = join(dir, 'pixel.png')
        await writeFile(path, PNG)

        const { url } = await client.uploadFile({
          path,
          filename: 'pixel.png',
          contentType: 'image/png',
        })

        expect(url).toMatch(/^https:\/\//)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('returns the balance as a number', async () => {
      const { balanceUsd } = await client.getBalance()

      expect(typeof balanceUsd).toBe('number')
      expect(Number.isFinite(balanceUsd)).toBe(true)
    })

    it('rejects a wrong key with 403 FORBIDDEN', async () => {
      const err = await caught(
        sandboxClient('not-a-real-key').getResult('any-request-id'),
      )

      expect(err).toMatchObject({ status: 403, code: 'FORBIDDEN' })
    })
  })
})
