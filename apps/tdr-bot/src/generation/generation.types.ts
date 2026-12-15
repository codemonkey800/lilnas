/**
 * Types shared by the generation feature and the admin page. Keep this file
 * free of Nest, discord.js and Node imports so the browser can import it.
 */

export type MediaKind = 'image' | 'video'

export const TASK_TYPES = [
  'text-to-image',
  'image-to-image',
  'text-to-video',
  'image-to-video',
  'video-to-video',
] as const
export type TaskType = (typeof TASK_TYPES)[number]

/** MuAPI's category name for each task type. */
export const MUAPI_CATEGORY: Record<TaskType, string> = {
  'text-to-image': 'Text to Image',
  'image-to-image': 'Image to Image',
  'text-to-video': 'Text to Video',
  'image-to-video': 'Image to Video',
  'video-to-video': 'Video to Video',
}

/** What a task type produces. */
export const OUTPUT_KIND: Record<TaskType, MediaKind> = {
  'text-to-image': 'image',
  'image-to-image': 'image',
  'text-to-video': 'video',
  'image-to-video': 'video',
  'video-to-video': 'video',
}

export const JOB_STATUSES = [
  'awaiting_confirmation', // priced, waiting for the user's yes
  'preparing', // an input is still being fetched (a video page link)
  'waiting', // a later step of a chain, blocked on the step before
  'submitted', // sent to MuAPI, being polled
  'delivering', // MuAPI finished; copying to S3 and posting
  'completed',
  'failed',
  'cancelled',
  'expired', // the confirmation was never given
] as const
export type JobStatus = (typeof JOB_STATUSES)[number]

/** In flight: counts toward the concurrency caps. */
export const ACTIVE_STATUSES: readonly JobStatus[] = [
  'preparing',
  'waiting',
  'submitted',
  'delivering',
]

/** Counts toward the 24-hour spend. Failed jobs are not charged by MuAPI; cancelled ones are when MuAPI had accepted them (a muapiRequestId). */
export const CHARGED_STATUSES: readonly JobStatus[] = [
  'waiting',
  'submitted',
  'delivering',
  'completed',
]

export interface GenerationInput {
  /** Label shown to the planning model: A1 (attachment), R1 (reply), H1 (history), L1 (link), P1 (earlier result), S1 (earlier step). */
  ref: string
  kind: MediaKind | 'page'
  source:
    'attachment' | 'reply' | 'history' | 'link' | 'page' | 'result' | 'step'
  /** How the request uses it. */
  use?: 'source' | 'reference'
  /** Absent for 'step' until that step has finished, and for 'page' until downloaded. */
  url?: string
  name?: string
  contentType?: string
  sizeBytes?: number
  /** Videos only, when it could be measured. */
  durationSec?: number
  /** Discord attachments: where to re-read the message for a fresh link. */
  discord?: { channelId: string; messageId: string; attachmentId: string }
  /** 'result' and 'step': the job and which of its outputs. */
  jobId?: string
  outputIndex?: number
  /** 'page': the download-service job fetching it. */
  downloadJobId?: string
}

export interface JobOutput {
  /** MuAPI's link. */
  sourceUrl: string
  bucket: string
  key: string
  /** Our copy. */
  publicUrl: string
  contentType: string
  sizeBytes: number
  kind: MediaKind
}
