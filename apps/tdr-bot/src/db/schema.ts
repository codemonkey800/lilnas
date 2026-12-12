import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  real,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'

import type {
  GenerationInput,
  JobOutput,
  JobStatus,
  TaskType,
} from 'src/generation/generation.types'

export const REMINDER_STATUSES = [
  'active',
  'completed',
  'cancelled',
  'missed',
] as const
export type ReminderStatus = (typeof REMINDER_STATUSES)[number]

export const REMINDER_SOURCES = ['discord', 'admin'] as const
export type ReminderSource = (typeof REMINDER_SOURCES)[number]

/** Postgres table storing both one-time and recurring reminders. */
export const reminders = pgTable(
  'reminder',
  {
    id: text('id').primaryKey(),
    /** Creator of the reminder. */
    userId: text('user_id').notNull(),
    /** Creator's Discord username at creation; 'admin' from the admin page. */
    userName: text('user_name').notNull().default(''),
    guildId: text('guild_id').notNull().default(''),
    what: text('what').notNull(),
    isRecurring: boolean('is_recurring').notNull().default(false),
    /** Recurring only. */
    cronExpression: text('cron_expression'),
    /** One-time only. */
    scheduledAt: timestamp('scheduled_at', { mode: 'date' }),
    /** Recurring only, optional. */
    endsAt: timestamp('ends_at', { mode: 'date' }),
    scheduleDescription: text('schedule_description').notNull().default(''),
    channelId: text('channel_id'),
    /** People to tag on delivery; empty means the creator. */
    targetUserIds: text('target_user_ids').array().notNull().default([]),
    actionType: text('action_type').notNull().default('default'),
    status: text('status').$type<ReminderStatus>().notNull().default('active'),
    source: text('source').$type<ReminderSource>().notNull().default('discord'),
    nextRunAt: timestamp('next_run_at', { mode: 'date' }),
    lastRunAt: timestamp('last_run_at', { mode: 'date' }),
    runCount: integer('run_count').notNull().default(0),
    createdAt: timestamp('created_at', { mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'date' }).notNull().defaultNow(),
    cancelledAt: timestamp('cancelled_at', { mode: 'date' }),
  },
  table => [
    index('reminder_status_next_run_at_idx').on(table.status, table.nextRunAt),
    index('reminder_user_id_idx').on(table.userId),
  ],
)

/** Row type returned when selecting from the reminders table. */
export type Reminder = typeof reminders.$inferSelect

/** Insert payload accepted when creating a new reminder row. */
export type NewReminder = typeof reminders.$inferInsert

/** Single-row table (id = 'default') holding runtime LLM settings. */
export const botSettings = pgTable('bot_settings', {
  id: text('id').primaryKey().default('default'),
  models: jsonb('models').$type<Record<string, string>>(),
  temperature: real('temperature'),
  reasoningEffort: text('reasoning_effort'),
  systemPrompt: text('system_prompt'),
  updatedAt: timestamp('updated_at', { mode: 'date' }).notNull().defaultNow(),
})

/** Row type returned when selecting from the bot_settings table. */
export type BotSettingsRow = typeof botSettings.$inferSelect

/** One row per LLM call (text or image), for cost and debugging audits. */
export const llmCalls = pgTable(
  'llm_calls',
  {
    id: text('id').primaryKey(),
    requestId: text('request_id'),
    channelId: text('channel_id'),
    userId: text('user_id'),
    skill: text('skill'),
    operation: text('operation').notNull(),
    model: text('model').notNull(),
    role: text('role'),
    status: text('status').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cachedTokens: integer('cached_tokens'),
    costUsd: numeric('cost_usd', { precision: 10, scale: 6 }),
    durationMs: integer('duration_ms'),
    retries: integer('retries'),
    finishReason: text('finish_reason'),
    promptHash: text('prompt_hash'),
    prompt: jsonb('prompt'),
    output: jsonb('output'),
    createdAt: timestamp('created_at', { mode: 'date' }).defaultNow(),
  },
  table => [
    index('llm_calls_channel_id_created_at_idx').on(
      table.channelId,
      table.createdAt,
    ),
    index('llm_calls_created_at_idx').on(table.createdAt),
  ],
)

/** Row type returned when selecting from the llm_calls table. */
export type LlmCallRow = typeof llmCalls.$inferSelect

/** Insert payload accepted when recording an LLM call. */
export type NewLlmCallRow = typeof llmCalls.$inferInsert

/** Who wrote an emoji description: an admin by hand, or the vision model. */
export const EMOJI_SOURCES = ['manual', 'ai'] as const
export type EmojiSource = (typeof EMOJI_SOURCES)[number]

/** One row per Discord custom emoji the bot has seen; the prompt's emoji dictionary. */
export const emojiDictionary = pgTable(
  'emoji_dictionary',
  {
    id: text('id').primaryKey(), // Discord emoji snowflake
    guildId: text('guild_id').notNull(),
    name: text('name').notNull(),
    animated: boolean('animated').notNull().default(false),
    description: text('description'), // null until described
    source: text('source').$type<EmojiSource>(), // null until described
    model: text('model'), // set for source 'ai'
    describedAt: timestamp('described_at', { mode: 'date' }),
    deletedAt: timestamp('deleted_at', { mode: 'date' }),
    createdAt: timestamp('created_at', { mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'date' }).notNull().defaultNow(),
  },
  table => [index('emoji_dictionary_guild_id_idx').on(table.guildId)],
)

/** Row type returned when selecting from the emoji_dictionary table. */
export type EmojiRow = typeof emojiDictionary.$inferSelect

/** Insert payload accepted when recording an emoji. */
export type NewEmojiRow = typeof emojiDictionary.$inferInsert

/** One row per MuAPI generation request, from confirmation through delivery. */
export const generationJobs = pgTable(
  'generation_jobs',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    userName: text('user_name').notNull(),
    guildId: text('guild_id').notNull(),
    channelId: text('channel_id').notNull(),
    requestMessageId: text('request_message_id'),
    status: text('status').$type<JobStatus>().notNull(),
    taskType: text('task_type').$type<TaskType>().notNull(),
    model: text('model').notNull(),
    endpoint: text('endpoint').notNull(),
    /** The request sent to MuAPI, or to send. */
    body: jsonb('body'),
    inputs: jsonb('inputs').$type<GenerationInput[]>().notNull().default([]),
    promptSummary: text('prompt_summary').notNull().default(''),
    estimatedCostUsd: numeric('estimated_cost_usd', {
      precision: 10,
      scale: 4,
    }),
    costNote: text('cost_note'),
    muapiRequestId: text('muapi_request_id'),
    outputs: jsonb('outputs').$type<JobOutput[]>().notNull().default([]),
    error: text('error'),
    deliveryMessageId: text('delivery_message_id'),
    /** Jobs that are steps of one request share a chain. */
    chainId: text('chain_id'),
    stepIndex: integer('step_index').notNull().default(0),
    nextPollAt: timestamp('next_poll_at', { mode: 'date' }),
    pollCount: integer('poll_count').notNull().default(0),
    deliveryAttempts: integer('delivery_attempts').notNull().default(0),
    createdAt: timestamp('created_at', { mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'date' }).notNull().defaultNow(),
    submittedAt: timestamp('submitted_at', { mode: 'date' }),
    completedAt: timestamp('completed_at', { mode: 'date' }),
  },
  table => [
    index('generation_jobs_status_next_poll_at_idx').on(
      table.status,
      table.nextPollAt,
    ),
    index('generation_jobs_user_id_created_at_idx').on(
      table.userId,
      table.createdAt,
    ),
    index('generation_jobs_channel_id_created_at_idx').on(
      table.channelId,
      table.createdAt,
    ),
    index('generation_jobs_chain_id_idx').on(table.chainId),
    index('generation_jobs_delivery_message_id_idx').on(
      table.deliveryMessageId,
    ),
  ],
)

/** Row as stored; `estimatedCostUsd` is a string because pg returns numeric so. */
export type GenerationJobRow = typeof generationJobs.$inferSelect

/** Insert payload as drizzle sees it (cost as a numeric string). */
export type NewGenerationJobRow = typeof generationJobs.$inferInsert

/** Single-row table (id = 'default') holding generation settings. */
export const generationSettings = pgTable('generation_settings', {
  id: text('id').primaryKey().default('default'),
  data: jsonb('data').$type<Record<string, unknown>>(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).notNull().defaultNow(),
})

/** Row type returned when selecting from the generation_settings table. */
export type GenerationSettingsRow = typeof generationSettings.$inferSelect
