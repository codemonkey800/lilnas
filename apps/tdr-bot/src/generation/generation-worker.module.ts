import { Module } from '@nestjs/common'

import { EmojiDictionaryModule } from 'src/emojis/emoji-dictionary.module'
import { LlmCoreModule } from 'src/llm/llm-core.module'
import { LLMModule } from 'src/messages/llm/llm.module'
import { PromptsModule } from 'src/messages/prompts/prompts.module'

import { GenerationDeliveryService } from './delivery/generation-delivery.service'
import { GenerationModule } from './generation.module'
import { GenerationPollerService } from './poller/generation-poller.service'
import { GenerationVoiceService } from './voice/generation-voice.service'

/**
 * The background half of the generation feature: the poller that follows every
 * MuAPI job and the delivery that posts results. It needs the Discord client
 * and the MinIO connection, which the app module provides globally, and the
 * orchestration service from the LLM module. It also says its posts in the
 * bot's voice, which needs the LLM client, the prompts and the emoji
 * dictionary; the voice service lives here, not in the generation module, which
 * the skills import.
 */
@Module({
  imports: [
    EmojiDictionaryModule,
    GenerationModule,
    LlmCoreModule,
    LLMModule,
    PromptsModule,
  ],
  providers: [
    GenerationDeliveryService,
    GenerationPollerService,
    GenerationVoiceService,
  ],
  exports: [
    GenerationDeliveryService,
    GenerationPollerService,
    GenerationVoiceService,
  ],
})
export class GenerationWorkerModule {}
