import { auditModel } from 'src/generation/catalog/audit'
import { MUAPI_CATEGORY } from 'src/generation/generation.types'
import {
  MUAPI_DEFAULT_BASE_URL,
  MuapiClient,
} from 'src/generation/muapi/muapi.client'
import type { MuapiModelDetail } from 'src/generation/muapi/muapi.schemas'

/** Runs with `pnpm audit:models`. Public endpoints only, so it needs no key. */
const describeLive = process.env.MUAPI_AUDIT === '1' ? describe : describe.skip

const CONCURRENCY = 10
const TIMEOUT_MS = 120_000

describeLive('the live MuAPI catalog', () => {
  it(
    'has only fields and models the bot has been told about',
    async () => {
      const client = new MuapiClient({
        baseUrl: MUAPI_DEFAULT_BASE_URL,
        apiKey: null,
        sandbox: true,
      })
      const categories = new Set(Object.values(MUAPI_CATEGORY))
      const queue = (await client.listModels())
        .filter(
          model =>
            categories.has(model.category) &&
            model.enabled &&
            !model.comingSoon,
        )
        .map(model => model.name)
      expect(queue.length).toBeGreaterThan(300)

      const details: MuapiModelDetail[] = []
      const worker = async () => {
        for (let name = queue.shift(); name; name = queue.shift()) {
          details.push(await client.getModel(name))
        }
      }
      await Promise.all(Array.from({ length: CONCURRENCY }, worker))

      const problems = details.flatMap(detail =>
        auditModel(detail).map(problem => `${detail.name}: ${problem}`),
      )
      expect(problems.sort()).toEqual([])
    },
    TIMEOUT_MS,
  )
})
