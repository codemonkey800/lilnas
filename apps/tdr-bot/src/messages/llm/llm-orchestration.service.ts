import { randomUUID } from 'node:crypto'

import {
  BaseMessage,
  HumanMessage,
  RemoveMessage,
} from '@langchain/core/messages'
import { BaseCheckpointSaver } from '@langchain/langgraph'
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { Mutex } from 'async-mutex'
import { nanoid } from 'nanoid'

import { LlmClient } from 'src/llm/client/llm-client'
import { toMessageName } from 'src/llm/conversation/message-name'
import { pruneHistory } from 'src/llm/conversation/prune'
import { trimConversation } from 'src/llm/conversation/trim'
import { buildGraph } from 'src/llm/graph/build-graph'
import { GRAPH_CHECKPOINTER } from 'src/llm/graph/checkpointer'
import type { PendingFollowUp } from 'src/llm/graph/state'
import { threadIdFor } from 'src/llm/graph/thread-id'
import { LlmMetricsService } from 'src/llm/observability/llm-metrics.service'
import { SkillRegistry } from 'src/llm/skills/skill.registry'
import type { DiscordIdentity } from 'src/media-operations/request-handling/types/request-context.type'
import {
  type MessageMedia,
  type ReplyContext,
  toStoredMedia,
} from 'src/messages/message-media'
import { PromptService } from 'src/messages/prompts/prompt.service'
import { LLMStringContentSchema } from 'src/schemas/llm.schemas'
import { MessageResponse } from 'src/schemas/messages'
import { TdrBotMetricsService } from 'src/tdr-bot-metrics.service'

/** Skill label for turns that failed before the router picked one. */
const UNKNOWN_SKILL = 'unknown'

/**
 * Owns the compiled skills graph that processes every user message.
 *
 * The graph flow is:
 *   Start → router → runSkill → (reroute → router | finalize) → End
 *
 * The router picks a skill (fast path, pending follow-up, or LLM classifier)
 * and the skill produces the reply messages. A skill may reroute once per
 * turn; a second reroute goes to the chat fallback. Finalize checks the reply
 * and prunes the thread to MAX_THREAD_MESSAGES, and the turn is checkpointed
 * once, when it finishes.
 */
@Injectable()
export class LLMOrchestrationService implements OnModuleInit {
  private readonly logger = new Logger(LLMOrchestrationService.name)

  private app!: ReturnType<typeof buildGraph>

  /** One mutex per thread with turns in flight, so a channel never races. */
  private readonly threadLocks = new Map<
    string,
    { mutex: Mutex; holders: number }
  >()

  constructor(
    @Inject(GRAPH_CHECKPOINTER)
    private readonly checkpointer: BaseCheckpointSaver,
    private readonly promptService: PromptService,
    private readonly registry: SkillRegistry,
    private readonly llm: LlmClient,
    private readonly llmMetrics: LlmMetricsService,
    private readonly metrics: TdrBotMetricsService,
  ) {}

  /** Compiles the skills graph. */
  onModuleInit() {
    this.metrics.initLlmRequests(this.registry.ids())

    this.app = buildGraph({
      registry: this.registry,
      llm: this.llm,
      metrics: this.llmMetrics,
      trim: trimConversation,
      systemPrompt: () => this.promptService.getSystemPrompt(),
      checkpointer: this.checkpointer,
    })

    this.logger.log(
      { skills: this.registry.ids() },
      'LLM orchestration graph compiled',
    )
  }

  /** Runs `fn` once every earlier turn on the same thread has finished. */
  private async withThreadLock<T>(
    threadId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const lock = this.threadLocks.get(threadId) ?? {
      mutex: new Mutex(),
      holders: 0,
    }
    lock.holders++
    this.threadLocks.set(threadId, lock)
    try {
      return await lock.mutex.runExclusive(fn)
    } finally {
      if (--lock.holders === 0) {
        this.threadLocks.delete(threadId)
      }
    }
  }

  /**
   * Resolves when every turn and thread write already queued for the channel
   * has finished. Takes the channel's thread lock and releases it at once, so
   * it resolves immediately when nothing is in flight, and never rejects.
   *
   * Nothing running inside a turn (a skill, an `onResponse` callback) may call
   * this, {@link appendToThread}, or the generation delivery service: the
   * mutex is not reentrant, so the call would wait for the turn that is
   * waiting for it and never return.
   */
  async whenIdle(channelId: string): Promise<void> {
    await this.withThreadLock(threadIdFor({ channelId }), async () => {}).catch(
      () => undefined,
    )
  }

  /** Messages checkpointed for a channel's thread; empty for an unknown channel. */
  async getThreadMessages(channelId: string): Promise<BaseMessage[]> {
    const snapshot = await this.app.getState({
      configurable: { thread_id: threadIdFor({ channelId }) },
    })

    return snapshot.values?.messages ?? []
  }

  /**
   * Writes to a channel's thread without running a turn, for results that
   * arrive after the turn that started them (a finished background job, a
   * question about it). No router, skill or LLM call runs.
   *
   * Takes the same per-thread lock as {@link sendMessage}, so it waits for a
   * turn in flight and never interleaves with one. The update is recorded as
   * coming from `finalize`, the last node, so the thread is left finished and
   * ready for the next turn rather than paused mid-graph. Works on a channel
   * with no checkpoint yet. Failures throw; the caller decides what to do.
   *
   * @param params.messages - Messages to append, usually one AIMessage. Any
   *   without an id get one, since pruning removes messages by id.
   * @param params.followUp - Sets `pendingFollowUps[userId]`, so that user's
   *   next message routes to `skill` with `data`. Other users' follow-ups
   *   are left as they are; without it, follow-ups are untouched.
   */
  async appendToThread({
    channelId,
    messages,
    followUp,
  }: {
    channelId: string
    messages: BaseMessage[]
    followUp?: { userId: string; skill: string; data: unknown }
  }): Promise<void> {
    for (const message of messages) {
      if (!message.id) {
        message.id = randomUUID()
        message.lc_kwargs.id = message.id
      }
    }

    const threadId = threadIdFor({ channelId })
    const config = { configurable: { thread_id: threadId } }

    await this.withThreadLock(threadId, async () => {
      const { values } = await this.app.getState(config)
      const existing: BaseMessage[] = values?.messages ?? []

      const update: {
        messages: (BaseMessage | RemoveMessage)[]
        pendingFollowUps?: Record<string, PendingFollowUp>
      } = {
        messages: [...messages, ...pruneHistory([...existing, ...messages])],
      }
      if (followUp) {
        update.pendingFollowUps = {
          ...values?.pendingFollowUps,
          [followUp.userId]: {
            skill: followUp.skill,
            data: followUp.data,
            createdAt: Date.now(),
          },
        }
      }

      await this.app.updateState(config, update, 'finalize')
    })

    this.logger.debug(
      { channelId, count: messages.length, followUp: followUp?.skill },
      'Appended to thread',
    )
  }

  /**
   * Public entry point: formats the user input, invokes the compiled
   * LangGraph, records metrics, and returns the final response.
   *
   * @param params.message - Raw message content from the user.
   * @param params.user - Display name of the message author.
   * @param params.userId - Discord user ID (falls back to `user`).
   * @param params.discord - The sender's Discord identity, carried to media
   *   strategies for attribution. Callers without a Discord message (the
   *   graph-test stdin loop) omit it and get one built from `userId`/`user`.
   * @param params.guildId - Discord guild ID for reminder delivery.
   * @param params.channelId - Conversation thread: history is kept per channel.
   * @param params.media - Image and video attachments of the message and of the
   *   message it replies to. Skills get them with their URLs; the stored human
   *   message keeps them without URLs, which expire.
   * @param params.replyTo - The message this one replies to, if any.
   * @param params.messageId - Discord id of the message being answered, so
   *   skills can reply to it later; omitted outside Discord.
   * @param params.onResponse - Runs with the finished response while the
   *   channel's thread lock is still held (the chat handler posts the reply
   *   from it, so nothing queued behind the turn posts first). Not called when
   *   the turn throws. If it rejects, so does this method, with the same
   *   error; the turn itself still counts as a success.
   * @returns The AI-generated response text and any generated images.
   */
  async sendMessage({
    message,
    user,
    userId,
    discord,
    guildId,
    channelId,
    media,
    replyTo,
    messageId,
    onResponse,
  }: {
    message: string
    user: string
    userId?: string
    discord?: DiscordIdentity
    guildId?: string
    channelId: string
    media?: MessageMedia[]
    replyTo?: ReplyContext
    messageId?: string
    /** Runs with the finished response while the channel's thread lock is still held. */
    onResponse?: (response: MessageResponse) => Promise<void>
  }): Promise<MessageResponse> {
    const finalUserId = userId || user
    const finalDiscord = discord ?? {
      userId: finalUserId,
      username: user,
    }

    this.logger.debug(
      { user, message, userId: finalUserId },
      'Invoking LLM Orchestration',
    )

    const humanMessage = new HumanMessage({
      id: nanoid(),
      content: message,
      name: toMessageName(user),
      additional_kwargs: {
        displayName: user,
        // who wrote the message, so later turns know whose media it holds
        senderId: finalUserId,
        ...(media?.length ? { media: toStoredMedia(media) } : {}),
      },
    })
    const threadId = threadIdFor({ channelId })
    const startTime = Date.now()

    let skill = UNKNOWN_SKILL
    let turnFailed = true
    try {
      return await this.withThreadLock(threadId, async () => {
        const result = await this.app.invoke(
          {
            messages: [humanMessage],
            userId: finalUserId,
            discord: finalDiscord,
            channelId,
            guildId: guildId ?? '',
            media,
            replyTo,
            messageId,
          },
          // Checkpoint once, when the turn finishes: a failed turn leaves
          // nothing half-saved, and a turn stores one copy of the history.
          { configurable: { thread_id: threadId }, durability: 'exit' },
        )
        skill = result.skill ?? skill

        const lastMessage = result.messages.at(-1)
        if (!lastMessage) {
          throw new Error('Did not receive a message')
        }
        const content = LLMStringContentSchema.parse(lastMessage.content)
        const response: MessageResponse = {
          images: result.images ?? [],
          content,
        }

        turnFailed = false
        this.metrics.llmRequest(skill, 'success')
        this.metrics.observeLlmDuration(skill, Date.now() - startTime)

        await onResponse?.(response)
        return response
      })
    } catch (error) {
      if (turnFailed) {
        this.metrics.llmRequest(skill, 'error')
        this.metrics.observeLlmDuration(skill, Date.now() - startTime)
      }
      throw error
    }
  }
}
