import { AIMessage } from '@langchain/core/messages'
import { Client, Collection } from 'discord.js'

import {
  createMockMessage,
  createMockMetricsService,
} from 'src/__tests__/test-utils'
import { ChristmasHandler } from 'src/messages/handlers/christmas.handler'
import { MessageContext } from 'src/messages/types'

const context: MessageContext = {
  requestId: 'req-1',
  userId: 'user-123',
  channelId: 'channel-1',
}

describe('ChristmasHandler', () => {
  const client = { user: { id: 'bot-1' } } as unknown as Client
  const llm = { call: jest.fn(), generateImage: jest.fn() }
  const prompts = {
    getSystemPrompt: jest.fn(),
    getStyleNote: jest.fn(),
  }
  const orchestration = {
    getThreadMessages: jest.fn(),
    appendToThread: jest.fn(),
  }
  const responseService = { sendReply: jest.fn() }
  const typingIndicator = { start: jest.fn(), stop: jest.fn() }

  const handler = new ChristmasHandler(
    client,
    llm as never,
    prompts as never,
    orchestration as never,
    responseService as never,
    typingIndicator as never,
    createMockMetricsService(),
  )

  const mentioning = (content: string) =>
    createMockMessage({
      content: `<@${client.user?.id}> ${content}`,
      mentions: {
        users: new Collection([[client.user!.id, client.user]]),
      },
    })

  const sentContent = () => responseService.sendReply.mock.calls[0][1].content

  beforeEach(() => {
    jest.resetAllMocks()
    jest.useFakeTimers({ now: new Date('2026-12-24T12:00:00-08:00') })
    orchestration.getThreadMessages.mockResolvedValue([])
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('canHandle', () => {
    it.each([
      'merry christmas',
      'MERRY CHRISTMAS everyone',
      'ok Merry  Christmas!',
    ])('matches "%s"', content => {
      expect(handler.canHandle(createMockMessage({ content }))).toBe(true)
    })

    it.each(['merry', 'christmas', 'merry christmassy', 'merry christmas?'])(
      'does not match "%s"',
      content => {
        expect(handler.canHandle(createMockMessage({ content }))).toBe(false)
      },
    )

    it('takes a mention that is only the greeting', () => {
      expect(handler.canHandle(mentioning('Merry Christmas!'))).toBe(true)
    })

    it('leaves a mention that asks for something to the chat handler', () => {
      expect(handler.canHandle(mentioning('draw a merry christmas card'))).toBe(
        false,
      )
    })

    it.each([
      ['2026-12-01T00:00:00-08:00', true],
      ['2026-12-25T23:59:59-08:00', true],
      ['2026-11-30T23:59:59-08:00', false],
      ['2026-12-26T00:00:00-08:00', false],
    ])('at %s matches: %s', (now, expected) => {
      jest.setSystemTime(new Date(now))
      const message = createMockMessage({ content: 'merry christmas' })

      expect(handler.canHandle(message)).toBe(expected)
    })
  })

  describe('handle', () => {
    const message = () => createMockMessage({ content: 'merry christmas' })

    it('replies with the voiced laugh and records both sides', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.2)
      llm.call.mockResolvedValue({ output: 'hohoho :santa:' })

      const result = await handler.handle(message(), context)

      expect(result.handled).toBe(true)
      expect(sentContent()).toBe('hohoho :santa:')
      expect(orchestration.appendToThread).toHaveBeenCalledWith({
        channelId: expect.any(String),
        messages: [expect.anything(), new AIMessage('hohoho :santa:')],
      })
    })

    it.each([
      [0.19, 'Also wish them a merry Christmas'],
      [0.2, 'Do not wish anyone a merry Christmas'],
    ])('rolls %s and tells the model: %s', async (roll, rule) => {
      jest.spyOn(Math, 'random').mockReturnValue(roll)
      llm.call.mockResolvedValue({ output: 'hohoho merry christmas' })

      await handler.handle(message(), context)

      const prompt = llm.call.mock.calls[0][0].messages.at(-2)
      expect(prompt.content).toContain(rule)
    })

    it.each([
      [0.2, 'hohoho'],
      [0, 'hohoho merry christmas'],
    ])(
      'with roll %s sends "%s" when the model fails',
      async (roll, fallback) => {
        jest.spyOn(Math, 'random').mockReturnValue(roll)
        llm.call.mockRejectedValue(new Error('timeout'))

        await handler.handle(message(), context)

        expect(sentContent()).toBe(fallback)
      },
    )

    it('falls back when a winning roll loses the wish', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      llm.call.mockResolvedValue({ output: 'hohoho' })

      await handler.handle(message(), context)

      expect(sentContent()).toBe('hohoho merry christmas')
    })

    it('writes the greeting in lowercase whatever the model does', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      llm.call.mockResolvedValue({ output: 'hohoho Merry  CHRISTMAS :EZ:' })

      await handler.handle(message(), context)

      expect(sentContent()).toBe('hohoho merry christmas :EZ:')
    })

    it('still counts as handled when recording fails', async () => {
      llm.call.mockResolvedValue({ output: 'hohoho merry christmas' })
      orchestration.appendToThread.mockRejectedValue(new Error('db down'))

      const result = await handler.handle(message(), context)

      expect(result.handled).toBe(true)
    })
  })
})
