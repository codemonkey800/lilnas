/**
 * LLMOrchestrationService.appendToThread against the real compiled graph, a
 * MemorySaver checkpointer and a FakeLlmClient. The skills are small test
 * doubles, so the tests see exactly what each turn handed them.
 */

// Distinct message ids per turn: the global nanoid mock would collapse them.
let nanoidCounter = 0
jest.mock('nanoid', () => ({
  nanoid: jest.fn(() => `nano-${++nanoidCounter}`),
}))

import {
  AIMessage,
  BaseMessage,
  HumanMessage,
  SystemMessage,
} from '@langchain/core/messages'
import { MemorySaver } from '@langchain/langgraph'

import { createMockMetricsService } from 'src/__tests__/test-utils'
import { MAX_THREAD_MESSAGES } from 'src/llm/conversation/prune'
import { threadIdFor } from 'src/llm/graph/thread-id'
import { LlmMetricsService } from 'src/llm/observability/llm-metrics.service'
import { Skill, SkillInput } from 'src/llm/skills/skill.interface'
import { SkillRegistry } from 'src/llm/skills/skill.registry'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'
import { LLMOrchestrationService } from 'src/messages/llm/llm-orchestration.service'
import { PromptService } from 'src/messages/prompts/prompt.service'

const CHANNEL = 'chan-1'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}

describe('LLMOrchestrationService.appendToThread', () => {
  let checkpointer: MemorySaver
  let service: LLMOrchestrationService
  let echoInputs: SkillInput[]
  let jobInputs: SkillInput[]
  let slowStarted: ReturnType<typeof deferred>
  let slowRelease: ReturnType<typeof deferred>

  const echo: Skill = {
    id: 'echo',
    description: 'echoes',
    run: async input => {
      echoInputs.push(input)
      return { messages: [new AIMessage(`echo: ${input.message.content}`)] }
    },
  }

  const jobs: Skill = {
    id: 'jobs',
    description: 'answers background questions',
    run: async input => {
      jobInputs.push(input)
      return { messages: [new AIMessage('job answered')] }
    },
  }

  const slow: Skill = {
    id: 'slow',
    description: 'waits to be released',
    match: input => input.message.content === 'slow',
    run: async () => {
      slowStarted.resolve()
      await slowRelease.promise
      return { messages: [new AIMessage('slow done')] }
    },
  }

  function send(message: string, userId = 'u-1', channelId = CHANNEL) {
    return service.sendMessage({ message, user: userId, userId, channelId })
  }

  async function texts(channelId = CHANNEL): Promise<string[]> {
    const messages = await service.getThreadMessages(channelId)
    return messages.map(m => String(m.content))
  }

  /** The checkpointed follow-ups for a channel's thread. */
  async function followUps(
    channelId = CHANNEL,
  ): Promise<Record<string, { skill: string; data: unknown }>> {
    const tuple = await checkpointer.getTuple({
      configurable: { thread_id: threadIdFor({ channelId }) },
    })
    return (tuple?.checkpoint.channel_values.pendingFollowUps ?? {}) as Record<
      string,
      { skill: string; data: unknown }
    >
  }

  beforeEach(() => {
    echoInputs = []
    jobInputs = []
    slowStarted = deferred()
    slowRelease = deferred()
    checkpointer = new MemorySaver()

    const llm = new FakeLlmClient().script('router.classify', {
      skill: 'echo',
    })
    service = new LLMOrchestrationService(
      checkpointer,
      {
        getSystemPrompt: () => new SystemMessage('system'),
      } as unknown as PromptService,
      new SkillRegistry([echo, jobs, slow]),
      llm,
      { routerDecision: jest.fn() } as unknown as LlmMetricsService,
      createMockMetricsService(),
    )
    service.onModuleInit()
  })

  it('returns an appended message from getThreadMessages', async () => {
    await send('hello')
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('your image is ready')],
    })

    expect(await texts()).toEqual([
      'hello',
      'echo: hello',
      'your image is ready',
    ])
  })

  it('gives an appended message an id when it has none', async () => {
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [
        new AIMessage('no id'),
        new AIMessage({ id: 'kept', content: 'has id' }),
      ],
    })

    const messages = await service.getThreadMessages(CHANNEL)
    expect(messages[0].id).toEqual(expect.any(String))
    expect(messages[1].id).toBe('kept')
  })

  it('shows the appended message to the next turn in the skill history', async () => {
    await send('make a cat')
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('here is your cat')],
    })
    await send('now make it darker')

    const history = echoInputs.at(-1)!.history.map(m => String(m.content))
    expect(history).toContain('here is your cat')
    expect(history.indexOf('echo: make a cat')).toBeLessThan(
      history.indexOf('here is your cat'),
    )
  })

  it('leaves the thread finished, so the next turn runs from the router', async () => {
    await send('hi')
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('done')],
    })

    const state = await (
      service as unknown as {
        app: { getState: (c: object) => Promise<{ next: string[] }> }
      }
    ).app.getState({
      configurable: { thread_id: threadIdFor({ channelId: CHANNEL }) },
    })
    expect(state.next).toEqual([])
    await expect(send('again')).resolves.toMatchObject({
      content: 'echo: again',
    })
  })

  it("routes the follow-up user's next message to the named skill with the data", async () => {
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('that costs $4.50, run it?')],
      followUp: { userId: 'u-1', skill: 'jobs', data: { jobId: 'job-9' } },
    })

    const response = await send('yes')

    expect(response.content).toBe('job answered')
    expect(jobInputs).toHaveLength(1)
    expect(jobInputs[0].followUp).toEqual({ jobId: 'job-9' })
    expect(echoInputs).toHaveLength(0)
  })

  it('does not route other users through the follow-up, and keeps theirs', async () => {
    await send('hello')
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('for bob')],
      followUp: { userId: 'bob', skill: 'jobs', data: { for: 'bob' } },
    })
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('for alice')],
      followUp: { userId: 'alice', skill: 'jobs', data: { for: 'alice' } },
    })

    const pending = await followUps()
    expect(pending.bob).toMatchObject({ skill: 'jobs', data: { for: 'bob' } })
    expect(pending.alice).toMatchObject({
      skill: 'jobs',
      data: { for: 'alice' },
    })

    // A third person is not routed to the skill ...
    await send('hey', 'carol')
    expect(jobInputs).toHaveLength(0)
    // ... and bob's follow-up survives both turns that were not his.
    await send('ok', 'alice')
    expect((await followUps()).bob).toMatchObject({ data: { for: 'bob' } })

    await send('yes', 'bob')
    expect(jobInputs.at(-1)!.followUp).toEqual({ for: 'bob' })
  })

  it('stamps the follow-up with the time it was set', async () => {
    const before = Date.now()
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('q')],
      followUp: { userId: 'u-1', skill: 'jobs', data: null },
    })

    const { createdAt } = (await followUps())['u-1'] as unknown as {
      createdAt: number
    }
    expect(createdAt).toBeGreaterThanOrEqual(before)
    expect(createdAt).toBeLessThanOrEqual(Date.now())
  })

  it('leaves existing follow-ups untouched when none is given', async () => {
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('q')],
      followUp: { userId: 'u-1', skill: 'jobs', data: { a: 1 } },
    })
    await service.appendToThread({
      channelId: CHANNEL,
      messages: [new AIMessage('plain')],
    })

    expect((await followUps())['u-1']).toMatchObject({
      skill: 'jobs',
      data: { a: 1 },
    })
  })

  it('waits for a turn in flight on the same channel', async () => {
    const turn = send('slow')
    await slowStarted.promise

    let appended = false
    const append = service
      .appendToThread({
        channelId: CHANNEL,
        messages: [new AIMessage('late result')],
      })
      .then(() => {
        appended = true
      })

    await new Promise(r => setTimeout(r, 25))
    expect(appended).toBe(false)

    slowRelease.resolve()
    await turn
    await append

    expect(await texts()).toEqual(['slow', 'slow done', 'late result'])
  })

  it('does not wait for a turn on another channel', async () => {
    const turn = send('slow')
    await slowStarted.promise

    await service.appendToThread({
      channelId: 'chan-2',
      messages: [new AIMessage('elsewhere')],
    })
    expect(await texts('chan-2')).toEqual(['elsewhere'])

    slowRelease.resolve()
    await turn
  })

  it('appends to a channel with no checkpoint yet', async () => {
    await service.appendToThread({
      channelId: 'brand-new',
      messages: [new AIMessage('first words')],
      followUp: { userId: 'u-1', skill: 'jobs', data: 1 },
    })

    expect(await texts('brand-new')).toEqual(['first words'])
    expect((await followUps('brand-new'))['u-1']).toMatchObject({
      skill: 'jobs',
    })
    await expect(send('hi', 'u-2', 'brand-new')).resolves.toMatchObject({
      content: 'echo: hi',
    })
  })

  it('prunes a thread over the limit', async () => {
    const turns: BaseMessage[] = Array.from({ length: 150 }, (_, i) => [
      new HumanMessage({ id: `h${i}`, content: `q${i}` }),
      new AIMessage({ id: `a${i}`, content: `a${i}` }),
    ]).flat()

    await service.appendToThread({ channelId: CHANNEL, messages: turns })

    const kept = await service.getThreadMessages(CHANNEL)
    expect(kept.length).toBeLessThanOrEqual(MAX_THREAD_MESSAGES)
    expect(kept.length).toBeGreaterThan(MAX_THREAD_MESSAGES - 2)
    expect(HumanMessage.isInstance(kept[0])).toBe(true)
    expect(kept.at(-1)?.content).toBe('a149')
  })

  it('throws when the checkpointer fails', async () => {
    jest.spyOn(checkpointer, 'put').mockRejectedValue(new Error('db down'))

    await expect(
      service.appendToThread({
        channelId: CHANNEL,
        messages: [new AIMessage('x')],
      }),
    ).rejects.toThrow('db down')
  })
})
