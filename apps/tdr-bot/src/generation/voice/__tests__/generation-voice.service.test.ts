import {
  AIMessage,
  BaseMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages'

import {
  GenerationVoiceService,
  Notice,
} from 'src/generation/voice/generation-voice.service'
import { FakeLlmClient } from 'src/llm/testing/fake-llm-client'

const SYSTEM = new SystemMessage('you are tdr bot')
const STYLE = new SystemMessage('style: try :fox: and :wow:')

const notice = (extra: Partial<Notice> = {}): Notice => ({
  operation: 'generation.result',
  text: "here's your image (flux-schnell, $0.003)",
  require: ['flux-schnell', '$0.003'],
  ...extra,
})

function setup(thread: BaseMessage[] | Error = []) {
  const llm = new FakeLlmClient()
  const prompts = {
    getSystemPrompt: jest.fn(() => SYSTEM),
    getStyleNote: jest.fn((): SystemMessage | null => STYLE),
  }
  const orchestration = {
    getThreadMessages: jest.fn(async () => {
      if (thread instanceof Error) throw thread
      return thread
    }),
  }
  const emojis = {
    resolve: jest.fn((text: string) => ({
      text: text.replace(/:fox:/g, '<:fox:1>'),
    })),
  }
  const service = new GenerationVoiceService(
    llm,
    prompts as never,
    orchestration as never,
    emojis as never,
  )
  return { llm, prompts, orchestration, emojis, service }
}

const textOf = (message: BaseMessage) => String(message.content)

describe('GenerationVoiceService', () => {
  it('sends the system prompt, the recent thread, the notes and the facts', async () => {
    const thread = [
      new SystemMessage('old system'),
      new HumanMessage('make a fox'),
      new AIMessage('Heck yeah, on it'),
    ]
    const { llm, prompts, service } = setup(thread)
    llm.script('generation.result', 'ooh a fox z-image flux-schnell $0.003')

    await service.voice(
      'c1',
      notice({
        context: 'What was asked for: <user_text>a red fox</user_text>',
        tail: 'the error was: boom',
      }),
    )

    const [call] = llm.calls
    expect(call.role).toBe('chat')
    expect(call.overrides).toEqual({ timeoutMs: 15000, maxAttempts: 2 })
    const sent = call.messages
    expect(sent[0]).toBe(SYSTEM)
    expect(sent.slice(1, 3)).toEqual([thread[1], thread[2]])
    expect(sent).not.toContain(thread[0])
    expect(prompts.getStyleNote).toHaveBeenCalledWith([thread[1], thread[2]])
    expect(sent).toContain(STYLE)

    const opener = sent.find(
      message =>
        SystemMessage.isInstance(message) &&
        /heck yeah on/.test(textOf(message)),
    )
    expect(opener).toBeDefined()
    expect(sent.indexOf(STYLE)).toBeLessThan(sent.indexOf(opener!))

    const facts = textOf(sent[sent.length - 1])
    expect(facts).toContain("here's your image (flux-schnell, $0.003)")
    expect(facts).toContain('<user_text>a red fox</user_text>')
    expect(facts).toContain('"flux-schnell", "$0.003"')
    expect(facts).toContain('<error_text>the error was: boom</error_text>')
    expect(HumanMessage.isInstance(sent[sent.length - 1])).toBe(true)
  })

  it('keeps only the last 12 thread messages and drops orphaned tool messages', async () => {
    const thread: BaseMessage[] = [
      new ToolMessage({ content: 'orphan', tool_call_id: 'x' }),
      ...Array.from({ length: 12 }, (_, i) => new HumanMessage(`m${i}`)),
    ]
    const { llm, service } = setup(thread)
    llm.script('generation.result', 'flux-schnell $0.003')

    await service.voice('c1', notice())

    const kept = llm.calls[0].messages.filter(
      message =>
        HumanMessage.isInstance(message) && /^m\d+$/.test(textOf(message)),
    )
    expect(kept).toHaveLength(12)
    expect(llm.calls[0].messages.some(m => ToolMessage.isInstance(m))).toBe(
      false,
    )
  })

  it('leaves the style note out when there is none', async () => {
    const { llm, prompts, service } = setup()
    prompts.getStyleNote.mockReturnValue(null)
    llm.script('generation.result', 'flux-schnell $0.003')

    await service.voice('c1', notice())

    // system prompt, delivery prompt, facts
    expect(llm.calls[0].messages).toHaveLength(3)
  })

  it('returns the voiced text, shortcodes kept for the thread and resolved for Discord', async () => {
    const { llm, service } = setup()
    llm.script('generation.result', 'Look :fox: flux-schnell, $0.003')

    await expect(service.voice('c1', notice())).resolves.toEqual({
      thread: 'Look :fox: flux-schnell, $0.003',
      discord: 'Look <:fox:1> flux-schnell, $0.003',
    })
  })

  it('appends the tail after the voiced text, unresolved and unrewritten', async () => {
    const { llm, emojis, service } = setup()
    llm.script('generation.result', 'ugh :fox: flux-schnell $0.003')

    const result = await service.voice(
      'c1',
      notice({ tail: 'the error was: :fox: boom' }),
    )

    expect(result.thread).toBe(
      'ugh :fox: flux-schnell $0.003\nthe error was: :fox: boom',
    )
    expect(result.discord).toBe(
      'ugh <:fox:1> flux-schnell $0.003\nthe error was: :fox: boom',
    )
    expect(emojis.resolve).toHaveBeenCalledWith('ugh :fox: flux-schnell $0.003')
  })

  it('removes mentions the model wrote', async () => {
    const { llm, service } = setup()
    llm.script(
      'generation.result',
      '<@999> hey @everyone and @here <@&5> flux-schnell $0.003 <@!7>',
    )

    const result = await service.voice('c1', notice())

    expect(result.thread).toBe('hey and flux-schnell $0.003')
    expect(result.discord).not.toMatch(/<@|@everyone|@here/)
  })

  describe('falls back to the fixed text', () => {
    const fixed = "here's your image (flux-schnell, $0.003)"

    it('when the LLM throws', async () => {
      const { llm, service } = setup()
      llm.script('generation.result', new Error('boom'))
      await expect(service.voice('c1', notice())).resolves.toEqual({
        thread: fixed,
        discord: fixed,
      })
    })

    it('when the LLM times out', async () => {
      const { llm, service } = setup()
      llm.script(
        'generation.result',
        new Error('Request timed out after 15000ms'),
      )
      await expect(service.voice('c1', notice())).resolves.toEqual({
        thread: fixed,
        discord: fixed,
      })
    })

    it.each(['', '   ', '<@1> '])(
      'when the answer is empty (%j)',
      async answer => {
        const { llm, service } = setup()
        llm.script('generation.result', answer)
        const result = await service.voice('c1', notice())
        expect(result.discord).toBe(fixed)
      },
    )

    it('when a required string is missing', async () => {
      const { llm, service } = setup()
      llm.script('generation.result', 'ooh a fox flux-schnell')
      const result = await service.voice('c1', notice())
      expect(result).toEqual({ thread: fixed, discord: fixed })
    })

    it('when a required pattern is missing', async () => {
      const { llm, service } = setup()
      llm.script('generation.failure', "aw. you weren't charged.")
      const result = await service.voice(
        'c1',
        notice({
          operation: 'generation.failure',
          text: "that one failed. you weren't charged. try attaching the file.",
          require: ["weren't charged", /attach/i],
        }),
      )
      expect(result.discord).toBe(
        "that one failed. you weren't charged. try attaching the file.",
      )
    })

    it('when the answer is far too long', async () => {
      const { llm, service } = setup()
      llm.script('generation.result', `flux-schnell $0.003 ${'x'.repeat(1200)}`)
      const result = await service.voice('c1', notice())
      expect(result.discord).toBe(fixed)
    })

    it('still appends the tail to the fixed text', async () => {
      const { llm, service } = setup()
      llm.script('generation.result', new Error('boom'))
      const result = await service.voice(
        'c1',
        notice({ tail: 'the error was: x' }),
      )
      expect(result.discord).toBe(`${fixed}\nthe error was: x`)
      expect(result.thread).toBe(`${fixed}\nthe error was: x`)
    })
  })

  it('accepts curly apostrophes in a required phrase', async () => {
    const { llm, service } = setup()
    llm.script('generation.failure', 'aw, you weren’t charged')

    const result = await service.voice(
      'c1',
      notice({
        operation: 'generation.failure',
        text: 'fixed',
        require: ["weren't charged"],
      }),
    )

    expect(result.thread).toBe('aw, you weren’t charged')
  })

  it('still voices when the thread cannot be read', async () => {
    const { llm, prompts, service } = setup(new Error('graph down'))
    llm.script('generation.result', 'ooh flux-schnell $0.003')

    const result = await service.voice('c1', notice())

    expect(result.discord).toBe('ooh flux-schnell $0.003')
    expect(prompts.getStyleNote).toHaveBeenCalledWith([])
  })
})
