/**
 * LLMOrchestrationService.sendMessage's `onResponse` and `whenIdle` against
 * the real compiled graph, a MemorySaver checkpointer and a FakeLlmClient.
 */

// Distinct message ids per turn: the global nanoid mock would collapse them.
let nanoidCounter = 0
jest.mock('nanoid', () => ({
  nanoid: jest.fn(() => `nano-${++nanoidCounter}`),
}))

import { AIMessage, SystemMessage } from '@langchain/core/messages'
import { MemorySaver } from '@langchain/langgraph'

import { createMockMetricsService } from 'src/__tests__/test-utils'
import { LlmMetricsService } from 'src/llm/observability/llm-metrics.service'
import { Skill } from 'src/llm/skills/skill.interface'
import { SkillRegistry } from 'src/llm/skills/skill.registry'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'
import { LLMOrchestrationService } from 'src/messages/llm/llm-orchestration.service'
import { PromptService } from 'src/messages/prompts/prompt.service'
import { MessageResponse } from 'src/schemas/messages'
import { TdrBotMetricsService } from 'src/tdr-bot-metrics.service'

const CHANNEL = 'chan-1'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}

/** True when `promise` has not settled after a few macrotasks. */
async function staysPending(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  await new Promise(r => setTimeout(r, 25))
  return !settled
}

describe('LLMOrchestrationService onResponse and whenIdle', () => {
  let service: LLMOrchestrationService
  let metrics: jest.Mocked<TdrBotMetricsService>

  const echo: Skill = {
    id: 'echo',
    description: 'echoes',
    run: async input => ({
      messages: [new AIMessage(`echo: ${input.message.content}`)],
    }),
  }

  const boom: Skill = {
    id: 'boom',
    description: 'fails',
    match: input => input.message.content === 'boom',
    run: async () => {
      throw new Error('skill blew up')
    },
  }

  function send(
    onResponse?: (response: MessageResponse) => Promise<void>,
    message = 'hello',
  ) {
    return service.sendMessage({
      message,
      user: 'u-1',
      userId: 'u-1',
      channelId: CHANNEL,
      onResponse,
    })
  }

  beforeEach(() => {
    metrics = createMockMetricsService()
    const llm = new FakeLlmClient().script('router.classify', { skill: 'echo' })
    service = new LLMOrchestrationService(
      new MemorySaver(),
      {
        getSystemPrompt: () => new SystemMessage('system'),
      } as unknown as PromptService,
      new SkillRegistry([echo, boom]),
      llm,
      { routerDecision: jest.fn() } as unknown as LlmMetricsService,
      metrics,
    )
    service.onModuleInit()
  })

  describe('onResponse', () => {
    it('gets the response that sendMessage resolves with', async () => {
      const onResponse = jest.fn().mockResolvedValue(undefined)

      const response = await send(onResponse)

      expect(response.content).toBe('echo: hello')
      expect(onResponse).toHaveBeenCalledTimes(1)
      expect(onResponse).toHaveBeenCalledWith(response)
    })

    it('records the success metric before it runs', async () => {
      const seen: unknown[][] = []
      await send(async () => {
        seen.push(metrics.llmRequest.mock.calls.at(-1) ?? [])
        expect(metrics.observeLlmDuration).toHaveBeenCalledTimes(1)
      })

      expect(seen).toEqual([['echo', 'success']])
    })

    it('holds whenIdle and appendToThread until it resolves', async () => {
      const release = deferred()
      const entered = deferred()
      const turn = send(async () => {
        entered.resolve()
        await release.promise
      })
      await entered.promise

      const idle = service.whenIdle(CHANNEL)
      const append = service.appendToThread({
        channelId: CHANNEL,
        messages: [new AIMessage('late result')],
      })
      expect(await staysPending(idle)).toBe(true)
      expect(await staysPending(append)).toBe(true)
      expect(await staysPending(turn)).toBe(true)

      release.resolve()
      await Promise.all([turn, idle, append])

      const thread = await service.getThreadMessages(CHANNEL)
      expect(thread.map(m => String(m.content))).toEqual([
        'hello',
        'echo: hello',
        'late result',
      ])
    })

    it('rejects sendMessage with its error, frees the lock and counts no error', async () => {
      const failure = new Error('discord down')

      await expect(
        send(async () => {
          throw failure
        }),
      ).rejects.toBe(failure)

      await expect(service.whenIdle(CHANNEL)).resolves.toBeUndefined()
      expect(metrics.llmRequest).toHaveBeenCalledTimes(1)
      expect(metrics.llmRequest).toHaveBeenCalledWith('echo', 'success')
      expect(metrics.llmRequest).not.toHaveBeenCalledWith(
        expect.anything(),
        'error',
      )
      await expect(send()).resolves.toMatchObject({ content: 'echo: hello' })
    })

    it('is not called when the turn throws', async () => {
      const onResponse = jest.fn().mockResolvedValue(undefined)

      await expect(send(onResponse, 'boom')).rejects.toThrow()

      expect(onResponse).not.toHaveBeenCalled()
      expect(metrics.llmRequest).toHaveBeenCalledWith(
        expect.any(String),
        'error',
      )
      await expect(service.whenIdle(CHANNEL)).resolves.toBeUndefined()
    })

    it('behaves as before when none is given', async () => {
      await expect(send()).resolves.toMatchObject({ content: 'echo: hello' })
      expect(metrics.llmRequest).toHaveBeenCalledWith('echo', 'success')
    })
  })

  describe('whenIdle', () => {
    it('resolves at once on a channel with no turn', async () => {
      await expect(service.whenIdle('quiet')).resolves.toBeUndefined()
    })

    it('leaves the lock map clean', async () => {
      await service.whenIdle(CHANNEL)

      const locks = (
        service as unknown as { threadLocks: Map<string, unknown> }
      ).threadLocks
      expect(locks.size).toBe(0)
    })

    it('does not wait for a turn on another channel', async () => {
      const release = deferred()
      const entered = deferred()
      const turn = send(async () => {
        entered.resolve()
        await release.promise
      })
      await entered.promise

      await expect(service.whenIdle('elsewhere')).resolves.toBeUndefined()

      release.resolve()
      await turn
    })
  })
})
