import { MessageType } from '@langchain/core/messages'

import type {
  EmojiSource,
  LlmCallRow,
  ReminderSource,
  ReminderStatus,
} from 'src/db/schema'
import type { EmojiAnalysis } from 'src/emojis/emoji-analysis'
import type { ReconcileStatus } from 'src/emojis/emoji-sync.service'
import type { JobStatus, TaskType } from 'src/generation/generation.types'
import type { GenerationSettings } from 'src/generation/settings/generation-settings.schema'
import type { Settings } from 'src/llm/settings/settings.schema'
import type { ReminderActionType } from 'src/reminders/reminder.types'
import { ImageResponse } from 'src/schemas/graph'

export interface ConversationToolCall {
  id?: string
  name: string
  args: Record<string, unknown>
}

/** One checkpointed message in a channel's conversation thread. */
export interface ConversationMessage {
  id?: string
  type: MessageType
  content: string
  name?: string
  /** Request that produced this message (AI messages from the graph only). */
  requestId?: string
  toolCalls?: ConversationToolCall[]
  images?: ImageResponse[]
}

export type SettingsResponse = Settings & { updatedAt: string }

export interface HealthResponse {
  status: string
  timestamp: string
  uptime: number
  version: string
}

export interface ChannelInfo {
  id: string
  name: string
  type: string
}

export interface SendMessageRequest {
  content: string
}

export interface SendMessageResponse {
  success: boolean
  message?: string
  sentAt?: string
}

export interface TranscriptChannel {
  channelId: string
  /** Discord channel name, or the id when the channel isn't cached. */
  name: string
  lastAt: string
  calls: number
}

export interface TranscriptTotals {
  costUsd: number
  inputTokens: number
  outputTokens: number
}

/** One page of a channel's thread, newest page first. */
export interface TranscriptResponse {
  messages: ConversationMessage[]
  /** Audited calls for the requests on this page. */
  calls: LlmCallRow[]
  /** Date-scoped channel totals; only on the first (newest) page. */
  totals: TranscriptTotals | null
  /** `before` for the next older page, or null at the start of the thread. */
  nextCursor: number | null
}

export interface ReminderView {
  id: string
  status: ReminderStatus
  source: ReminderSource
  what: string
  userId: string
  userName: string
  targetUserIds: string[]
  targetUserNames: string[]
  guildId: string
  channelId: string | null
  channelName: string | null
  isRecurring: boolean
  cronExpression: string | null
  scheduledAt: string | null
  endsAt: string | null
  scheduleDescription: string
  nextRunAt: string | null
  lastRunAt: string | null
  runCount: number
  actionType: ReminderActionType
  createdAt: string
  updatedAt: string
  cancelledAt: string | null
}

export interface MemberInfo {
  id: string
  username: string
  displayName: string
  avatarUrl: string | null
}

export type ScheduleBody =
  | { kind: 'once'; at: string }
  | { kind: 'recurring'; cron: string; endsAt?: string | null }

export interface CreateReminderBody {
  userId: string
  what: string
  schedule: ScheduleBody
  scheduleDescription?: string
  channelId?: string | null
  targetUserIds?: string[]
  actionType?: ReminderActionType
}

export type UpdateReminderBody = Partial<Omit<CreateReminderBody, 'userId'>>

export interface ReminderFilter {
  status: ReminderStatus | 'all'
  userId?: string
}

export interface ReminderRuns {
  runs: string[]
}

export interface ReminderPreview {
  runs: string[]
  description: string
}

export type { ReconcileStatus }

export interface EmojiView {
  id: string
  guildId: string
  name: string
  animated: boolean
  /** '<:name:id>' or '<a:name:id>'. */
  key: string
  imageUrl: string
  description: string | null
  source: EmojiSource | null
  model: string | null
  describedAt: string | null
  deletedAt: string | null
  updatedAt: string
}

export interface EmojiListResponse {
  emojis: EmojiView[]
  reconcile: ReconcileStatus
}

export interface UpdateEmojiBody {
  description: string
}

export interface PlaygroundMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface PlaygroundChatBody {
  model: string
  messages: PlaygroundMessage[]
  /** Replaces the saved system prompt for this call when non-empty. */
  systemPromptDraft?: string
  /** Discord-style author name stamped on user messages. */
  author?: string
}

export interface PlaygroundChatResponse {
  /** The model output as written: shortcodes and whatever tokens it made up. */
  raw: string
  /** `raw` after emoji resolution: what Discord would get. */
  reply: string
  model: string
  usage: { input: number; output: number; cached: number; costUsd: number }
  durationMs: number
  emojis: EmojiAnalysis
  dictionarySize: number
}

export interface GenerationSettingsResponse extends GenerationSettings {
  /** From the environment: always allowed, not editable. */
  ownerUserIds: string[]
  updatedAt: string
}

export interface GenerationModelOption {
  name: string
  family: string
  costUsd: number
  dynamicPricing: boolean
}

export interface GenerationSummary {
  sandbox: boolean
  /** null when MuAPI did not answer. */
  balanceUsd: number | null
  activeJobs: number
  /** Last 24 hours. */
  spend: {
    userId: string
    userName: string
    spentUsd: number
    /** Null for an owner, who has no cap. */
    capUsd: number | null
    /**
     * ISO time the person next has room under the cap. Null below the cap, and
     * when no job leaving the window can make room.
     */
    roomAt: string | null
  }[]
}

export interface GenerationJobView {
  id: string
  status: JobStatus
  taskType: TaskType
  model: string
  userId: string
  userName: string
  channelId: string
  channelName: string | null
  promptSummary: string
  estimatedCostUsd: number | null
  costNote: string | null
  inputs: {
    ref: string
    kind: string
    source: string
    use: string | null
    name: string | null
    /** `GET /generation/jobs/:id/inputs/:ref` has a file to show. */
    previewable: boolean
  }[]
  /** MuAPI's id for the job; null until it accepted it. */
  muapiRequestId: string | null
  body: Record<string, unknown> | null
  outputs: { publicUrl: string; kind: string; sizeBytes: number }[]
  error: string | null
  chainId: string | null
  stepIndex: number
  createdAt: string
  submittedAt: string | null
  completedAt: string | null
  cancellable: boolean
}

export interface GenerationJobCounts {
  /** Every job, whatever the filters. */
  total: number
  /** Jobs that match the request's `status` and `userId`; equals `total` with no filter. */
  matching: number
  /**
   * Jobs per status for the request's `userId` (everyone when absent). The
   * `status` filter does not narrow it. Every JobStatus is a key; 0 when there
   * are none.
   */
  byStatus: Record<JobStatus, number>
}

/** One page of `GET /generation/jobs`, newest first. */
export interface GenerationJobsResponse {
  jobs: GenerationJobView[]
  /** `cursor` for the next older page, or null at the end. */
  nextCursor: string | null
  /** The same on every page: `cursor` does not change it. */
  counts: GenerationJobCounts
}

/** `GET /generation/jobs/:id`; `chain` is there when the job has a `chainId`. */
export interface GenerationJobDetail extends GenerationJobView {
  chain?: GenerationJobView[]
}
