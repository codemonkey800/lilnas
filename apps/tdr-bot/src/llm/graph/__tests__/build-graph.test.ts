import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages'
import { MemorySaver } from '@langchain/langgraph'

import { MAX_THREAD_MESSAGES } from 'src/llm/conversation/prune'
import { trimConversation } from 'src/llm/conversation/trim'
import { buildGraph, FOLLOW_UP_TTL_MS } from 'src/llm/graph/build-graph'
import { LlmMetricsService } from 'src/llm/observability/llm-metrics.service'
import { runWithRequestContext } from 'src/llm/observability/request-context'
import { Skill, SkillOutput } from 'src/llm/skills/skill.interface'
import { SkillRegistry } from 'src/llm/skills/skill.registry'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'
import type { MessageMedia, ReplyContext } from 'src/messages/message-media'

const discord = { userId: 'u1', username: 'user' }

function makeSkill(
  id: string,
  run: Skill['run'],
  match?: Skill['match'],
): Skill & { run: jest.Mock } {
  return { id, description: `${id} skill`, match, run: jest.fn(run) }
}

const media = (
  origin: MessageMedia['origin'],
  kind: MessageMedia['kind'],
): MessageMedia => ({
  origin,
  kind,
  url: 'https://cdn.discordapp.com/attachments/c/a/file',
  name: 'file',
  contentType: null,
  sizeBytes: 1,
  channelId: 'c1',
  messageId: 'm1',
  attachmentId: 'a1',
})

const reply = (text: string, extra: Partial<SkillOutput> = {}) =>
  Promise.resolve({ messages: [new AIMessage(text)], ...extra })

function setup(skills: Skill[]) {
  const llm = new FakeLlmClient()
  const metrics = { routerDecision: jest.fn() }
  const graph = buildGraph({
    registry: new SkillRegistry(skills),
    llm,
    metrics: metrics as unknown as LlmMetricsService,
    trim: trimConversation,
    systemPrompt: () => new SystemMessage('system'),
    checkpointer: new MemorySaver(),
  })
  const send = (
    text: string,
    userId = 'u1',
    threadId = 't1',
    extra: {
      media?: MessageMedia[]
      replyTo?: ReplyContext
      messageId?: string
    } = {},
  ) =>
    graph.invoke(
      {
        messages: [new HumanMessage(text)],
        userId,
        channelId: 'c1',
        guildId: 'g1',
        discord: { ...discord, userId },
        ...extra,
      },
      { configurable: { thread_id: threadId } },
    )
  return { llm, metrics, send, graph }
}

describe('buildGraph', () => {
  let echo: ReturnType<typeof makeSkill>
  let other: ReturnType<typeof makeSkill>
  let chat: ReturnType<typeof makeSkill>

  beforeEach(() => {
    echo = makeSkill(
      'echo',
      () => reply('echoed'),
      input => /^echo/.test(String(input.message.content)),
    )
    other = makeSkill('other', () => reply('other done'))
    chat = makeSkill('chat', () => reply('chat done'))
  })

  it('routes to a skill whose match() accepts the message', async () => {
    const { send, metrics, llm } = setup([echo, other, chat])
    const result = await send('echo hi')

    expect(result.messages.at(-1)?.content).toBe('echoed')
    expect(llm.calls).toHaveLength(0)
    expect(metrics.routerDecision).toHaveBeenCalledWith({
      skill: 'echo',
      source: 'fastpath',
    })
  })

  it('stamps AI replies with the active request id', async () => {
    const { send } = setup([echo, other, chat])
    const result = await runWithRequestContext({ requestId: 'req-1' }, () =>
      send('echo hi'),
    )

    expect(result.messages.at(-1)?.additional_kwargs.requestId).toBe('req-1')
  })

  it('asks the router LLM when no fast path matches', async () => {
    const { send, metrics, llm } = setup([echo, other, chat])
    llm.script('router.classify', { skill: 'other' })
    const result = await send('something')

    expect(result.messages.at(-1)?.content).toBe('other done')
    expect(llm.calls[0].role).toBe('reasoning')
    expect(metrics.routerDecision).toHaveBeenCalledWith({
      skill: 'other',
      source: 'llm',
    })
    const system = llm.calls[0].messages[0].content as string
    expect(system).toContain('echo: echo skill')
    expect(system).toContain('other: other skill')
  })

  it('falls back to chat when the router LLM fails', async () => {
    const { send, llm } = setup([echo, other, chat])
    llm.script('router.classify', new Error('boom'))
    const result = await send('something')

    expect(result.messages.at(-1)?.content).toBe('chat done')
  })

  it('never sends the router an orphaned tool result from a cut history window', async () => {
    const { graph, llm } = setup([echo, other, chat])
    llm.script('router.classify', { skill: 'other' })
    // The last four history messages start on the tool result, whose call
    // falls outside the window.
    await graph.invoke(
      {
        messages: [
          new HumanMessage('lookup'),
          new AIMessage({
            content: '',
            tool_calls: [{ id: 'c1', name: 'search', args: {} }],
          }),
          new ToolMessage({ content: 'found', tool_call_id: 'c1' }),
          new AIMessage('here it is'),
          new HumanMessage('thanks'),
          new AIMessage('np'),
          new HumanMessage('something'),
        ],
        userId: 'u1',
        channelId: 'c1',
        guildId: 'g1',
        discord,
      },
      { configurable: { thread_id: 't-orphan' } },
    )

    const sent = llm.calls[0].messages
    expect(sent.some(m => ToolMessage.isInstance(m))).toBe(false)
    expect(sent.map(m => m.content)).toEqual([
      expect.stringContaining('Pick the skill'),
      'here it is',
      'thanks',
      'np',
      'something',
    ])
  })

  it('passes media and the replied-to message to the skill', async () => {
    const { send } = setup([echo, other, chat])
    const attached = [media('attachment', 'image'), media('reply', 'video')]
    const replyTo = { messageId: 'm0', content: 'look', fromBot: true }

    await send('echo this', 'u1', 't1', { media: attached, replyTo })

    const input = echo.run.mock.calls[0][0]
    expect(input.media).toEqual(attached)
    expect(input.replyTo).toEqual(replyTo)
  })

  it('passes the Discord message id to the skill, and not into the next turn', async () => {
    const { send } = setup([echo, other, chat])

    await send('echo this', 'u1', 't1', { messageId: 'd1' })
    await send('echo that', 'u1', 't1')

    expect(echo.run.mock.calls[0][0].messageId).toBe('d1')
    expect(echo.run.mock.calls[1][0].messageId).toBeUndefined()
  })

  it('leaves messageId unset when none was given', async () => {
    const { send } = setup([echo, other, chat])

    await send('echo this')

    expect(echo.run.mock.calls[0][0].messageId).toBeUndefined()
  })

  it('leaves media and replyTo unset when the turn has none', async () => {
    const { send } = setup([echo, other, chat])

    await send('echo this')

    const input = echo.run.mock.calls[0][0]
    expect(input.media).toBeUndefined()
    expect(input.replyTo).toBeUndefined()
  })

  it('does not carry media into the next turn on the thread', async () => {
    const { send } = setup([echo, other, chat])

    await send('echo one', 'u1', 't1', {
      media: [media('attachment', 'image')],
    })
    await send('echo two')

    expect(echo.run.mock.calls[1][0].media).toBeUndefined()
  })

  it('tells the router what media the message carries', async () => {
    const { send, llm } = setup([echo, other, chat])
    llm.script('router.classify', { skill: 'other' })

    await send('make this darker', 'u1', 't1', {
      media: [media('attachment', 'image'), media('attachment', 'video')],
    })

    expect(llm.calls[0].messages[0].content as string).toContain(
      'The message has 1 image and 1 video attached.',
    )
  })

  it('tells the router about media on the replied-to message', async () => {
    const { send, llm } = setup([echo, other, chat])
    llm.script('router.classify', { skill: 'other' })

    await send('make this darker', 'u1', 't1', {
      media: [media('reply', 'image')],
    })

    expect(llm.calls[0].messages[0].content as string).toContain(
      'The message replies to one with 1 image attached.',
    )
  })

  it('adds no media line to the router prompt without media', async () => {
    const { send, llm } = setup([echo, other, chat])
    llm.script('router.classify', { skill: 'other' })

    await send('something')

    const system = llm.calls[0].messages[0].content as string
    expect(system).not.toContain('attached')
    expect(system).not.toContain('replies to')
  })

  it('falls back to chat when the router LLM returns an unknown skill', async () => {
    const { send, llm } = setup([echo, other, chat])
    llm.script('router.classify', () => ({ skill: 'nope' }))
    const result = await send('something')

    expect(result.messages.at(-1)?.content).toBe('chat done')
  })

  it('passes the system prompt and trimmed history to the skill', async () => {
    const { send } = setup([echo, chat])
    await send('echo one')
    await send('echo two')

    const input = echo.run.mock.calls[1][0]
    expect(input.message.content).toBe('echo two')
    expect(input.history[0].content).toBe('system')
    expect(input.history.map((m: { content: unknown }) => m.content)).toEqual([
      'system',
      'echo one',
      'echoed',
    ])
    expect(input.userId).toBe('u1')
    expect(input.discord).toEqual(discord)
  })

  it('routes the next message back to a skill that asked for a follow-up, then clears it', async () => {
    echo.run
      .mockImplementationOnce(() =>
        reply('which one?', { followUp: { data: { n: 1 } } }),
      )
      .mockImplementationOnce(() => reply('got it'))
    const { send, metrics, llm } = setup([echo, other, chat])

    await send('echo start')
    const second = await send('the second')
    const third = await send('plain message')

    expect(second.messages.at(-1)?.content).toBe('got it')
    expect(echo.run.mock.calls[1][0].followUp).toEqual({ n: 1 })
    expect(metrics.routerDecision).toHaveBeenNthCalledWith(2, {
      skill: 'echo',
      source: 'followup',
    })
    // Cleared: the third message is classified normally again.
    expect(echo.run.mock.calls).toHaveLength(2)
    expect(llm.calls).toHaveLength(1)
    expect(third.pendingFollowUps.u1).toBeUndefined()
  })

  it('stamps a follow-up with its creation time', async () => {
    echo.run.mockImplementationOnce(() =>
      reply('which one?', { followUp: { data: { n: 1 } } }),
    )
    const { send } = setup([echo, other, chat])
    const before = Date.now()

    const first = await send('echo start')

    expect(first.pendingFollowUps.u1?.createdAt).toBeGreaterThanOrEqual(before)
  })

  it('still routes back to a follow-up that is within the TTL', async () => {
    echo.run
      .mockImplementationOnce(() =>
        reply('which one?', { followUp: { data: { n: 1 } } }),
      )
      .mockImplementationOnce(() => reply('got it'))
    const { send, metrics } = setup([echo, other, chat])
    const now = Date.now()
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now)

    await send('echo start')
    spy.mockReturnValue(now + FOLLOW_UP_TTL_MS)
    await send('the second')
    spy.mockRestore()

    expect(echo.run.mock.calls[1][0].followUp).toEqual({ n: 1 })
    expect(metrics.routerDecision).toHaveBeenLastCalledWith({
      skill: 'echo',
      source: 'followup',
    })
  })

  it('ignores an expired follow-up, routes normally and does not pass it to the skill', async () => {
    echo.run.mockImplementationOnce(() =>
      reply('which one?', { followUp: { data: { n: 1 } } }),
    )
    const { send, metrics, llm } = setup([echo, other, chat])
    llm.script('router.classify', { skill: 'other' })
    const now = Date.now()
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now)

    await send('echo start')
    spy.mockReturnValue(now + FOLLOW_UP_TTL_MS + 1)
    const second = await send('the second')
    spy.mockRestore()

    expect(second.messages.at(-1)?.content).toBe('other done')
    expect(echo.run).toHaveBeenCalledTimes(1)
    expect(metrics.routerDecision).toHaveBeenLastCalledWith({
      skill: 'other',
      source: 'llm',
    })
    expect(second.pendingFollowUps.u1).toBeUndefined()
  })

  it('does not hand an expired follow-up to the same skill when it is re-picked', async () => {
    echo.run
      .mockImplementationOnce(() =>
        reply('which one?', { followUp: { data: { n: 1 } } }),
      )
      .mockImplementationOnce(() => reply('fresh'))
    const { send } = setup([echo, other, chat])
    const now = Date.now()
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now)

    await send('echo start')
    spy.mockReturnValue(now + FOLLOW_UP_TTL_MS + 1)
    await send('echo again')
    spy.mockRestore()

    expect(echo.run.mock.calls[1][0].followUp).toBeUndefined()
  })

  it('re-runs routing on the same message when a skill reroutes', async () => {
    echo.run.mockImplementationOnce(() =>
      reply('which one?', { followUp: { data: { n: 1 } } }),
    )
    echo.run.mockImplementationOnce(() =>
      Promise.resolve({ messages: [], followUp: null, reroute: true }),
    )
    const { send, metrics, llm } = setup([echo, other, chat])
    llm.script('router.classify', { skill: 'other' })

    await send('echo start')
    const second = await send('something else')

    expect(second.messages.at(-1)?.content).toBe('other done')
    expect(other.run.mock.calls[0][0].message.content).toBe('something else')
    expect(second.pendingFollowUps.u1).toBeUndefined()
    expect(metrics.routerDecision).toHaveBeenLastCalledWith({
      skill: 'other',
      source: 'llm',
    })
  })

  it('falls back to chat on a second reroute instead of looping', async () => {
    const rerouteAlways = makeSkill(
      'loopy',
      () => Promise.resolve({ messages: [], followUp: null, reroute: true }),
      input => /^loop/.test(String(input.message.content)),
    )
    const { send, metrics } = setup([rerouteAlways, chat])

    const result = await send('loop forever')

    expect(result.messages.at(-1)?.content).toBe('chat done')
    expect(rerouteAlways.run).toHaveBeenCalledTimes(2)
    expect(metrics.routerDecision).toHaveBeenLastCalledWith({
      skill: 'chat',
      source: 'fallback',
    })
  })

  it('resets the reroute count on the next turn', async () => {
    const rerouteAlways = makeSkill(
      'loopy',
      () => Promise.resolve({ messages: [], followUp: null, reroute: true }),
      input => /^loop/.test(String(input.message.content)),
    )
    const { send } = setup([rerouteAlways, chat])

    await send('loop once')
    await send('loop twice')

    expect(rerouteAlways.run).toHaveBeenCalledTimes(4)
  })

  describe('follow-ups in a shared channel', () => {
    const asksWhich = () =>
      reply('which one?', { followUp: { data: { n: 1 } } })

    it("does not resume one user's follow-up with another user's reply", async () => {
      echo.run
        .mockImplementationOnce(asksWhich)
        .mockImplementation(() => reply('fresh'))
      const { send, metrics, llm } = setup([echo, other, chat])
      llm.script('router.classify', { skill: 'other' })

      await send('echo start', 'alice')
      const bobs = await send('the first one', 'bob')

      expect(bobs.messages.at(-1)?.content).toBe('other done')
      expect(echo.run).toHaveBeenCalledTimes(1)
      expect(metrics.routerDecision).toHaveBeenLastCalledWith({
        skill: 'other',
        source: 'llm',
      })
      expect(bobs.pendingFollowUps.alice?.data).toEqual({ n: 1 })
    })

    it("hands a follow-up back to its owner after another user's turn", async () => {
      echo.run
        .mockImplementationOnce(asksWhich)
        .mockImplementationOnce(() => reply('got it'))
      const { send, llm } = setup([echo, other, chat])
      llm.script('router.classify', { skill: 'other' })

      await send('echo start', 'alice')
      await send('unrelated', 'bob')
      const alices = await send('the first one', 'alice')

      expect(alices.messages.at(-1)?.content).toBe('got it')
      expect(echo.run.mock.calls[1][0].followUp).toEqual({ n: 1 })
      expect(echo.run.mock.calls[1][0].userId).toBe('alice')
      expect(alices.pendingFollowUps.alice).toBeUndefined()
    })

    it("keeps each user's follow-up when two flows overlap", async () => {
      echo.run
        .mockImplementationOnce(() =>
          reply('alice: which?', { followUp: { data: 'a' } }),
        )
        .mockImplementationOnce(() =>
          reply('bob: which?', { followUp: { data: 'b' } }),
        )
        .mockImplementation(() => reply('done'))
      const { send } = setup([echo, other, chat])

      await send('echo a', 'alice')
      const afterBob = await send('echo b', 'bob')
      await send('answer', 'alice')
      await send('answer', 'bob')

      expect(Object.keys(afterBob.pendingFollowUps).sort()).toEqual([
        'alice',
        'bob',
      ])
      expect(echo.run.mock.calls[2][0].followUp).toBe('a')
      expect(echo.run.mock.calls[3][0].followUp).toBe('b')
    })

    it("keeps another user's follow-up when this user's skill reroutes", async () => {
      echo.run
        .mockImplementationOnce(asksWhich)
        .mockImplementationOnce(asksWhich)
        .mockImplementationOnce(() =>
          Promise.resolve({ messages: [], followUp: null, reroute: true }),
        )
      const { send, llm } = setup([echo, other, chat])
      llm.script('router.classify', { skill: 'other' })

      await send('echo a', 'alice')
      await send('echo b', 'bob')
      const rerouted = await send('never mind', 'bob')

      expect(rerouted.pendingFollowUps.bob).toBeUndefined()
      expect(rerouted.pendingFollowUps.alice?.skill).toBe('echo')
    })

    it('drops expired follow-ups from the checkpoint on the next turn', async () => {
      echo.run.mockImplementationOnce(asksWhich)
      const { send, llm } = setup([echo, other, chat])
      llm.script('router.classify', { skill: 'other' })
      const now = Date.now()
      const spy = jest.spyOn(Date, 'now').mockReturnValue(now)

      await send('echo start', 'alice')
      spy.mockReturnValue(now + FOLLOW_UP_TTL_MS + 1)
      const bobs = await send('unrelated', 'bob')
      spy.mockRestore()

      expect(bobs.pendingFollowUps).toEqual({})
    })
  })

  it('gives skill replies without an id one before storing them', async () => {
    const { send } = setup([echo, chat])
    const result = await send('echo hi')

    expect(result.messages.at(-1)?.id).toEqual(expect.any(String))
  })

  it('prunes the saved thread to the message limit on a human boundary', async () => {
    const { graph } = setup([echo, chat])
    const old = Array.from({ length: MAX_THREAD_MESSAGES / 2 }, (_, i) => [
      new HumanMessage({ id: `h${i}`, content: `old ${i}` }),
      new AIMessage({ id: `a${i}`, content: `reply ${i}` }),
    ]).flat()

    const result = await graph.invoke(
      {
        messages: [...old, new HumanMessage({ id: 'new', content: 'echo hi' })],
        userId: 'u1',
        channelId: 'c1',
        guildId: 'g1',
        discord,
      },
      { configurable: { thread_id: 't-prune' } },
    )
    const saved = await graph.getState({
      configurable: { thread_id: 't-prune' },
    })

    expect(result.messages).toHaveLength(MAX_THREAD_MESSAGES)
    expect(result.messages[0].id).toBe('h1')
    expect(result.messages.at(-1)?.content).toBe('echoed')
    expect(saved.values.messages.map((m: AIMessage) => m.id)).toEqual(
      result.messages.map(m => m.id),
    )
  })

  it('fails finalize when the skill does not end on a non-empty AI message', async () => {
    chat = makeSkill('chat', () => reply('   '))
    const { send, llm } = setup([chat])
    llm.script('router.classify', { skill: 'chat' })

    await expect(send('hi')).rejects.toThrow(/non-empty AI message/)
  })
})
