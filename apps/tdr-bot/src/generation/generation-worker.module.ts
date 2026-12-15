import { Module } from '@nestjs/common'

import { LLMModule } from 'src/messages/llm/llm.module'

import { GenerationDeliveryService } from './delivery/generation-delivery.service'
import { GenerationModule } from './generation.module'
import { GenerationPollerService } from './poller/generation-poller.service'

/**
 * The background half of the generation feature: the poller that follows every
 * MuAPI job and the delivery that posts results. It needs the Discord client
 * and the MinIO connection, which the app module provides globally, and the
 * orchestration service from the LLM module.
 */
@Module({
  imports: [GenerationModule, LLMModule],
  providers: [GenerationDeliveryService, GenerationPollerService],
  exports: [GenerationDeliveryService, GenerationPollerService],
})
export class GenerationWorkerModule {}
