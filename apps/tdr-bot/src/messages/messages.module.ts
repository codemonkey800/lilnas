import { Module } from '@nestjs/common'

import { EmojiDictionaryModule } from 'src/emojis/emoji-dictionary.module'
import { LlmCoreModule } from 'src/llm/llm-core.module'
import { ServicesModule } from 'src/services/services.module'

import { ChatHandler } from './handlers/chat.handler'
import { ChristmasHandler } from './handlers/christmas.handler'
import { IMessageHandler, MESSAGE_HANDLERS } from './handlers/handler.interface'
import { HandlerRegistry } from './handlers/handler.registry'
import { KeywordsHandler } from './handlers/keywords.handler'
import { LLMModule } from './llm/llm.module'
import { MessagesService } from './messages.service'
import { GuardMiddleware } from './middleware/guard.middleware'
import { PromptsModule } from './prompts/prompts.module'
import { ResponseService } from './response/response.service'
import { ResponseSanitizer } from './response/response-sanitizer'
import { TypingIndicatorService } from './response/typing-indicator.service'

@Module({
  imports: [
    LLMModule,
    LlmCoreModule,
    PromptsModule,
    ServicesModule,
    EmojiDictionaryModule,
  ],
  providers: [
    MessagesService,
    GuardMiddleware,
    ResponseSanitizer,
    TypingIndicatorService,
    ResponseService,

    ChristmasHandler,
    KeywordsHandler,
    ChatHandler,
    {
      provide: MESSAGE_HANDLERS,
      useFactory: (
        christmas: ChristmasHandler,
        keywords: KeywordsHandler,
        chat: ChatHandler,
      ): IMessageHandler[] => [christmas, keywords, chat],
      inject: [ChristmasHandler, KeywordsHandler, ChatHandler],
    },
    HandlerRegistry,
  ],
})
export class MessagesModule {}
