import { Injectable } from '@nestjs/common'
import { Counter, Gauge, Histogram, register } from '@prometheus-io/client'

type MessageHandler = 'chat' | 'christmas' | 'keywords'
type HandledStatus = 'success' | 'error'
type LlmStatus = 'success' | 'error'
type ImageGenerationStatus = 'success' | 'error'
type ResponseSentStatus =
  'success' | 'shortened' | 'truncated' | 'error' | 'fallback'
type ReminderType = 'recurring' | 'one_time'

const MESSAGE_HANDLERS: readonly MessageHandler[] = [
  'chat',
  'christmas',
  'keywords',
]
const OUTCOME_STATUSES: readonly (
  HandledStatus | LlmStatus | ImageGenerationStatus
)[] = ['success', 'error']
const RESPONSE_STATUSES: readonly ResponseSentStatus[] = [
  'success',
  'shortened',
  'truncated',
  'error',
  'fallback',
]
const REMINDER_TYPES: readonly ReminderType[] = ['recurring', 'one_time']

const messagesReceivedTotal = new Counter({
  name: 'tdr_bot_messages_received_total',
  help: 'Total number of Discord messages that matched a handler',
  labelNames: ['handler'],
  registers: [register],
})

const messagesHandledTotal = new Counter({
  name: 'tdr_bot_messages_handled_total',
  help: 'Total number of Discord messages handled, by handler and outcome',
  labelNames: ['handler', 'status'],
  registers: [register],
})

const llmRequestsTotal = new Counter({
  name: 'tdr_bot_llm_requests_total',
  help: 'Total number of LLM graph invocations by skill and outcome',
  labelNames: ['skill', 'status'],
  registers: [register],
})

const llmRequestDurationSeconds = new Histogram({
  name: 'tdr_bot_llm_request_duration_seconds',
  help: 'End-to-end duration of LLM graph invocations by skill',
  labelNames: ['skill'],
  buckets: [0.5, 1, 2.5, 5, 10, 15, 20, 30, 45, 60],
  registers: [register],
})

const imageGenerationsTotal = new Counter({
  name: 'tdr_bot_image_generations_total',
  help: 'Total number of DALL-E image generation attempts by status',
  labelNames: ['status'],
  registers: [register],
})

const responsesSentTotal = new Counter({
  name: 'tdr_bot_responses_sent_total',
  help: 'Total number of Discord replies sent, by outcome status',
  labelNames: ['status'],
  registers: [register],
})

const commandsExecutedTotal = new Counter({
  name: 'tdr_bot_commands_executed_total',
  help: 'Total number of slash commands executed by command name',
  labelNames: ['command'],
  registers: [register],
})

const remindersCreatedTotal = new Counter({
  name: 'tdr_reminders_created_total',
  help: 'Total number of reminders created',
  labelNames: ['type'],
  registers: [register],
})

const remindersDeliveredTotal = new Counter({
  name: 'tdr_reminders_delivered_total',
  help: 'Total number of reminders successfully delivered',
  registers: [register],
})

const remindersCancelledTotal = new Counter({
  name: 'tdr_reminders_cancelled_total',
  help: 'Total number of reminders cancelled',
  registers: [register],
})

const remindersFailedTotal = new Counter({
  name: 'tdr_reminders_failed_total',
  help: 'Total number of reminder delivery failures',
  labelNames: ['reason'],
  registers: [register],
})

const remindersActive = new Gauge({
  name: 'tdr_reminders_active',
  help: 'Number of currently active reminders',
  labelNames: ['type'],
  registers: [register],
})

/**
 * Thin wrapper around Prometheus counters, gauges, and histograms
 * that exposes domain-specific recording methods for the TDR Bot.
 *
 * All metrics are registered with the default `@prometheus-io/client` registry
 * and scraped at `/metrics` by Prometheus.
 */
@Injectable()
export class TdrBotMetricsService {
  /**
   * prom-client creates a labelled series on its first `inc`, so a series that
   * first appears at 1 gives `increase()` no earlier sample to subtract and the
   * event is lost (a single error after a deploy reads as 0). Every label set
   * known at startup is therefore created at 0 here.
   */
  constructor() {
    for (const handler of MESSAGE_HANDLERS) {
      messagesReceivedTotal.inc({ handler }, 0)
      for (const status of OUTCOME_STATUSES) {
        messagesHandledTotal.inc({ handler, status }, 0)
      }
    }
    for (const status of OUTCOME_STATUSES) {
      imageGenerationsTotal.inc({ status }, 0)
    }
    for (const status of RESPONSE_STATUSES) {
      responsesSentTotal.inc({ status }, 0)
    }
    for (const type of REMINDER_TYPES) {
      remindersCreatedTotal.inc({ type }, 0)
    }
  }

  /** Creates the skill/status LLM request series at 0 for the registered skills. */
  initLlmRequests(skills: readonly string[]): void {
    for (const skill of skills) {
      for (const status of OUTCOME_STATUSES) {
        llmRequestsTotal.inc({ skill, status }, 0)
      }
    }
  }

  /** Increments the total messages-received counter for the given handler. */
  messageReceived(handler: MessageHandler): void {
    messagesReceivedTotal.inc({ handler })
  }

  /** Increments the messages-handled counter with the handler and outcome status. */
  messageHandled(handler: MessageHandler, status: HandledStatus): void {
    messagesHandledTotal.inc({ handler, status })
  }

  /** Records an LLM graph invocation keyed by response type and success/error. */
  llmRequest(skill: string, status: LlmStatus): void {
    llmRequestsTotal.inc({ skill, status })
  }

  /** Observes the end-to-end duration of an LLM graph invocation (converted to seconds). */
  observeLlmDuration(skill: string, durationMs: number): void {
    llmRequestDurationSeconds.observe({ skill }, durationMs / 1000)
  }

  /** Records a DALL-E image generation attempt (success or error). */
  imageGeneration(status: ImageGenerationStatus): void {
    imageGenerationsTotal.inc({ status })
  }

  /** Records the outcome of sending a Discord reply. */
  responseSent(status: ResponseSentStatus): void {
    responsesSentTotal.inc({ status })
  }

  /** Increments the slash-command execution counter. */
  commandExecuted(command: string): void {
    commandsExecutedTotal.inc({ command })
  }

  /** Tracks a newly created reminder and increments the active gauge. */
  reminderCreated(type: ReminderType): void {
    remindersCreatedTotal.inc({ type })
    remindersActive.inc({ type })
  }

  /** Increments the successful-delivery counter. */
  reminderDelivered(): void {
    remindersDeliveredTotal.inc()
  }

  /** Records a cancellation and decrements the active gauge. */
  reminderCancelled(type: ReminderType): void {
    remindersCancelledTotal.inc()
    remindersActive.dec({ type })
  }

  /** Records a reminder delivery failure with a descriptive reason label. */
  reminderFailed(reason: string): void {
    remindersFailedTotal.inc({ reason })
  }

  /** Sets the active-reminders gauge from authoritative database counts. */
  setActiveReminders(counts: { recurring: number; oneTime: number }): void {
    remindersActive.set({ type: 'recurring' }, counts.recurring)
    remindersActive.set({ type: 'one_time' }, counts.oneTime)
  }
}
