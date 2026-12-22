import { ChannelType, Client, Collection } from 'discord.js'

import {
  createMockErrorClassificationService,
  createMockMessage,
  createMockMetricsService,
  createTestingModule,
  MessageBuilder,
} from 'src/__tests__/test-utils'
import { TDR_CHAT_CHANNEL } from 'src/constants/chat'
import { ChatHandler } from 'src/messages/handlers/chat.handler'
import { LLMOrchestrationService } from 'src/messages/llm/llm-orchestration.service'
import { ResponseService } from 'src/messages/response/response.service'
import { TypingIndicatorService } from 'src/messages/response/typing-indicator.service'
import { MessageContext } from 'src/messages/types'
import { TdrBotMetricsService } from 'src/tdr-bot-metrics.service'
import {
  ErrorCategory,
  ErrorClassificationService,
  ErrorSeverity,
  ErrorType,
} from 'src/utils/error-classifier'

const BOT_USER_ID = 'bot-user-id-123'

function makeClient(userId = BOT_USER_ID): jest.Mocked<Client> {
  return {
    user: { id: userId },
  } as unknown as jest.Mocked<Client>
}

function makeLLM(): jest.Mocked<LLMOrchestrationService> {
  return {
    // Like the real service, hands the response to `onResponse` before
    // resolving, and rejects with whatever it rejects with.
    sendMessage: jest.fn(async ({ onResponse }) => {
      const response = { content: 'LLM response', images: [] }
      await onResponse?.(response)
      return response
    }),
  } as unknown as jest.Mocked<LLMOrchestrationService>
}

function makeResponseService(): jest.Mocked<ResponseService> {
  return {
    sendReply: jest.fn().mockResolvedValue(undefined),
    sendErrorReply: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<ResponseService>
}

function makeTypingIndicator(): jest.Mocked<TypingIndicatorService> {
  return {
    start: jest.fn(),
    stop: jest.fn(),
  } as unknown as jest.Mocked<TypingIndicatorService>
}

function makeContext(): MessageContext {
  return { requestId: 'req-1', userId: 'user-123', channelId: 'channel-1' }
}

describe('ChatHandler', () => {
  let handler: ChatHandler
  let client: jest.Mocked<Client>
  let llm: jest.Mocked<LLMOrchestrationService>
  let responseService: jest.Mocked<ResponseService>
  let typingIndicator: jest.Mocked<TypingIndicatorService>
  let errorClassifier: jest.Mocked<ErrorClassificationService>

  beforeEach(async () => {
    client = makeClient()
    llm = makeLLM()
    responseService = makeResponseService()
    typingIndicator = makeTypingIndicator()
    errorClassifier =
      createMockErrorClassificationService() as jest.Mocked<ErrorClassificationService>

    const module = await createTestingModule([
      ChatHandler,
      { provide: Client, useValue: client },
      { provide: LLMOrchestrationService, useValue: llm },
      { provide: ResponseService, useValue: responseService },
      { provide: TypingIndicatorService, useValue: typingIndicator },
      { provide: ErrorClassificationService, useValue: errorClassifier },
      { provide: TdrBotMetricsService, useValue: createMockMetricsService() },
    ])

    handler = module.get(ChatHandler)
  })

  describe('canHandle', () => {
    it('returns true when the bot is mentioned', () => {
      const message = new MessageBuilder()
        .inGuild()
        .withMention(BOT_USER_ID)
        .withContent(`<@${BOT_USER_ID}> hello`)
        .build()

      expect(handler.canHandle(message)).toBe(true)
    })

    it('returns true for a question in the TDR chat channel', () => {
      const message = createMockMessage({
        content: 'what time is it?',
        channelId: 'ch-1',
        channel: {
          id: 'ch-1',
          type: ChannelType.GuildText,
          name: TDR_CHAT_CHANNEL,
          send: jest.fn(),
          sendTyping: jest.fn(),
        },
      })

      expect(handler.canHandle(message)).toBe(true)
    })

    it('returns false for a non-question in the TDR chat channel without mention', () => {
      const message = createMockMessage({
        content: 'hello everyone',
        channelId: 'ch-1',
        channel: {
          id: 'ch-1',
          type: ChannelType.GuildText,
          name: TDR_CHAT_CHANNEL,
          send: jest.fn(),
          sendTyping: jest.fn(),
        },
      })

      expect(handler.canHandle(message)).toBe(false)
    })

    it('returns false for a question in a non-TDR channel without mention', () => {
      const message = createMockMessage({
        content: 'what time is it?',
        channelId: 'ch-2',
        channel: {
          id: 'ch-2',
          type: ChannelType.GuildText,
          name: 'general',
          send: jest.fn(),
          sendTyping: jest.fn(),
        },
      })

      expect(handler.canHandle(message)).toBe(false)
    })

    it('returns false for a plain message in a non-TDR channel without mention', () => {
      const message = new MessageBuilder()
        .inGuild()
        .withContent('hello')
        .build()

      expect(handler.canHandle(message)).toBe(false)
    })

    it('returns true for a DM with a bot mention', () => {
      const message = new MessageBuilder()
        .inDM()
        .withMention(BOT_USER_ID)
        .withContent(`<@${BOT_USER_ID}> hi`)
        .build()

      expect(handler.canHandle(message)).toBe(true)
    })

    it('returns false when client.user is null (bot not ready)', () => {
      ;(client as unknown as { user: null }).user = null
      const message = new MessageBuilder()
        .inGuild()
        .withContent('hello')
        .build()

      expect(handler.canHandle(message)).toBe(false)
    })
  })

  describe('handle', () => {
    it('calls LLM, starts typing, and sends reply on success', async () => {
      const message = new MessageBuilder()
        .inGuild()
        .withMention(BOT_USER_ID)
        .withContent(`<@${BOT_USER_ID}> hello`)
        .build()

      const result = await handler.handle(message, makeContext())

      expect(typingIndicator.start).toHaveBeenCalledWith(message.channel)
      expect(llm.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'hello',
          userId: 'user-123',
          channelId: message.channelId,
        }),
      )
      expect(responseService.sendReply).toHaveBeenCalled()
      expect(typingIndicator.stop).toHaveBeenCalledWith(message.channelId)
      expect(result.handled).toBe(true)
    })

    it('passes the id of the Discord message to the LLM', async () => {
      const message = new MessageBuilder()
        .inGuild()
        .withMention(BOT_USER_ID)
        .withContent(`<@${BOT_USER_ID}> hello`)
        .build()

      await handler.handle(message, makeContext())

      expect(message.id).toBeTruthy()
      expect(llm.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: message.id }),
      )
    })

    it("passes the author's Discord identity to the LLM", async () => {
      const message = new MessageBuilder()
        .inGuild()
        .withMention(BOT_USER_ID)
        .withContent(`<@${BOT_USER_ID}> download inception`)
        .build()
      Object.assign(message.author, {
        username: 'alice.codes',
        globalName: 'Alice',
      })

      await handler.handle(message, makeContext())

      expect(llm.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          discord: {
            userId: 'user-123',
            username: 'alice.codes',
            displayName: 'Alice',
          },
        }),
      )
    })

    it('leaves displayName unset when the author has no global name', async () => {
      const message = new MessageBuilder()
        .inGuild()
        .withMention(BOT_USER_ID)
        .withContent(`<@${BOT_USER_ID}> hello`)
        .build()
      Object.assign(message.author, {
        username: 'alice.codes',
        globalName: null,
      })

      await handler.handle(message, makeContext())

      expect(llm.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          discord: {
            userId: 'user-123',
            username: 'alice.codes',
            displayName: undefined,
          },
        }),
      )
    })

    describe('attachments and replies', () => {
      const png = {
        id: 'a1',
        url: 'https://cdn.discordapp.com/attachments/c/a1/cat.png',
        name: 'cat.png',
        contentType: 'image/png',
        size: 10,
      }

      it('passes the attachments of a mention with no text', async () => {
        const message = createMockMessage({
          id: 'm1',
          content: `<@${BOT_USER_ID}>`,
          attachments: new Collection([['a1', png]]),
        })

        const result = await handler.handle(message, makeContext())

        expect(llm.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            message: '',
            media: [
              expect.objectContaining({
                origin: 'attachment',
                kind: 'image',
                url: png.url,
                messageId: 'm1',
                attachmentId: 'a1',
              }),
            ],
            replyTo: undefined,
          }),
        )
        expect(result.handled).toBe(true)
      })

      it('passes the replied-to message and its attachments', async () => {
        const reference = createMockMessage({
          id: 'm0',
          content: 'look at this',
          author: { id: BOT_USER_ID },
          attachments: new Collection([['a1', png]]),
        })
        const message = createMockMessage({
          id: 'm1',
          content: `<@${BOT_USER_ID}> make it darker`,
          reference: { messageId: 'm0' },
          fetchReference: jest.fn().mockResolvedValue(reference),
        })

        await handler.handle(message, makeContext())

        expect(llm.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'make it darker',
            media: [
              expect.objectContaining({ origin: 'reply', messageId: 'm0' }),
            ],
            replyTo: {
              messageId: 'm0',
              content: 'look at this',
              fromBot: true,
            },
          }),
        )
      })

      it('marks a reply to someone else as not from the bot', async () => {
        const reference = createMockMessage({
          id: 'm0',
          content: 'hi',
          author: { id: 'someone-else' },
        })
        const message = createMockMessage({
          content: `<@${BOT_USER_ID}> hello`,
          reference: { messageId: 'm0' },
          fetchReference: jest.fn().mockResolvedValue(reference),
        })

        await handler.handle(message, makeContext())

        expect(llm.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            replyTo: expect.objectContaining({ fromBot: false }),
          }),
        )
      })

      it('does not fetch a reference for a message that is not a reply', async () => {
        const fetchReference = jest.fn()
        const message = createMockMessage({
          content: `<@${BOT_USER_ID}> hello`,
          fetchReference,
        })

        await handler.handle(message, makeContext())

        expect(fetchReference).not.toHaveBeenCalled()
      })

      it('still answers when the replied-to message cannot be fetched', async () => {
        const message = createMockMessage({
          content: `<@${BOT_USER_ID}> hello`,
          attachments: new Collection([['a1', png]]),
          reference: { messageId: 'gone' },
          fetchReference: jest
            .fn()
            .mockRejectedValue(new Error('Unknown Message')),
        })

        const result = await handler.handle(message, makeContext())

        expect(llm.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'hello',
            media: [expect.objectContaining({ origin: 'attachment' })],
            replyTo: undefined,
          }),
        )
        expect(responseService.sendReply).toHaveBeenCalled()
        expect(result.handled).toBe(true)
      })
    })

    it('sends the reply from inside onResponse with the turn response', async () => {
      const response = {
        content: 'the turn said this',
        images: [{ title: 'cat', url: 'https://img.test/cat.png' }],
      }
      let insideTurn = false
      let sentInsideTurn = false
      llm.sendMessage.mockImplementation(async ({ onResponse }) => {
        insideTurn = true
        await onResponse?.(response)
        insideTurn = false
        return response
      })
      responseService.sendReply.mockImplementation(async () => {
        sentInsideTurn = insideTurn
      })

      const message = new MessageBuilder()
        .inGuild()
        .withContent('hello')
        .build()
      const result = await handler.handle(message, makeContext())

      expect(responseService.sendReply).toHaveBeenCalledTimes(1)
      expect(responseService.sendReply).toHaveBeenCalledWith(message, response)
      expect(sentInsideTurn).toBe(true)
      expect(responseService.sendErrorReply).not.toHaveBeenCalled()
      expect(result).toEqual({ handled: true, response })
    })

    it('sends the error reply when sending the reply throws', async () => {
      responseService.sendReply.mockRejectedValue(new Error('discord down'))

      const message = new MessageBuilder()
        .inGuild()
        .withContent('hello')
        .build()
      const result = await handler.handle(message, makeContext())

      expect(responseService.sendReply).toHaveBeenCalledTimes(1)
      expect(responseService.sendErrorReply).toHaveBeenCalledWith(
        message,
        expect.stringContaining('sorry something went wrong'),
      )
      expect(result).toEqual({ handled: true })
    })

    it('sends only the error reply when the turn throws', async () => {
      llm.sendMessage.mockRejectedValue(new Error('graph failed'))

      const message = new MessageBuilder()
        .inGuild()
        .withContent('hello')
        .build()
      await handler.handle(message, makeContext())

      expect(responseService.sendReply).not.toHaveBeenCalled()
      expect(responseService.sendErrorReply).toHaveBeenCalledTimes(1)
    })

    it('sends generic error reply when LLM throws a non-timeout error', async () => {
      llm.sendMessage.mockRejectedValue(new Error('LLM failure'))

      const message = new MessageBuilder()
        .inGuild()
        .withContent('hello')
        .build()
      const result = await handler.handle(message, makeContext())

      expect(responseService.sendErrorReply).toHaveBeenCalledWith(
        message,
        expect.stringContaining('sorry something went wrong'),
      )
      expect(typingIndicator.stop).toHaveBeenCalledWith(message.channelId)
      expect(result.handled).toBe(true)
    })

    it('sends timeout-specific error reply when error is classified as timeout', async () => {
      errorClassifier.classifyError.mockReturnValue({
        isRetryable: true,
        errorType: ErrorType.TIMEOUT,
        category: ErrorCategory.SYSTEM,
        severity: ErrorSeverity.MEDIUM,
      })

      llm.sendMessage.mockRejectedValue(new Error('Request timed out'))

      const message = new MessageBuilder()
        .inGuild()
        .withContent('hello')
        .build()
      const result = await handler.handle(message, makeContext())

      expect(responseService.sendErrorReply).toHaveBeenCalledWith(
        message,
        expect.stringContaining('taking too long'),
      )
      expect(typingIndicator.stop).toHaveBeenCalledWith(message.channelId)
      expect(result.handled).toBe(true)
    })
  })
})
