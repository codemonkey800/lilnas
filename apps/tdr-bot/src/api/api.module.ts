import { Module } from '@nestjs/common'

import { EmojisModule } from 'src/emojis/emojis.module'
import { GenerationModule } from 'src/generation/generation.module'
import { GenerationWorkerModule } from 'src/generation/generation-worker.module'
import { LlmCoreModule } from 'src/llm/llm-core.module'
import { LLMModule } from 'src/messages/llm/llm.module'
import { PlaygroundModule } from 'src/playground/playground.module'
import { RemindersModule } from 'src/reminders/reminders.module'
import { ServicesModule } from 'src/services/services.module'

import { ApiController } from './api.controller'
import { EmojisController } from './emojis.controller'
import { GenerationController } from './generation.controller'
import { PlaygroundController } from './playground.controller'
import { RemindersController } from './reminders.controller'
import { TranscriptController } from './transcript.controller'

@Module({
  controllers: [
    ApiController,
    EmojisController,
    GenerationController,
    PlaygroundController,
    RemindersController,
    TranscriptController,
  ],
  imports: [
    EmojisModule,
    GenerationModule,
    GenerationWorkerModule,
    LlmCoreModule,
    LLMModule,
    PlaygroundModule,
    RemindersModule,
    ServicesModule,
  ],
})
export class ApiModule {}
