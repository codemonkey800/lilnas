import type { BadgeTone } from '@lilnas/ui'

import type { GenerationJobView } from 'src/api/api.types'
import {
  JOB_STATUSES,
  type JobStatus,
  type TaskType,
} from 'src/generation/generation.types'
import { formatUsd } from 'src/generation/money'

export const STATUS_DISPLAY: Record<
  JobStatus,
  { label: string; tone: BadgeTone; live?: boolean }
> = {
  awaiting_confirmation: { label: 'Waiting for a yes', tone: 'warn' },
  preparing: { label: 'Fetching input', tone: 'accent' },
  waiting: { label: 'Waiting on earlier step', tone: 'mute' },
  submitted: { label: 'Running', tone: 'accent', live: true },
  delivering: { label: 'Delivering', tone: 'accent', live: true },
  completed: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'mute' },
  expired: { label: 'Expired', tone: 'mute' },
}

export const STATUS_OPTIONS = JOB_STATUSES.map(status => ({
  value: status,
  label: STATUS_DISPLAY[status].label,
}))

export const TASK_LABELS: Record<TaskType, string> = {
  'text-to-image': 'Text to image',
  'image-to-image': 'Image edit',
  'text-to-video': 'Text to video',
  'image-to-video': 'Image to video',
  'video-to-video': 'Video edit',
}

const INPUT_KINDS: Record<string, string> = {
  image: 'Image',
  video: 'Video',
  page: 'Video page',
}

const INPUT_SOURCES: Record<string, string> = {
  attachment: 'Attachment',
  reply: 'From the message replied to',
  history: 'From the channel',
  link: 'Link',
  page: 'Downloaded from a page',
  result: 'An earlier result',
  step: 'The result of an earlier step',
}

export function inputLines(input: GenerationJobView['inputs'][number]) {
  const kind = INPUT_KINDS[input.kind] ?? input.kind
  const source = INPUT_SOURCES[input.source] ?? input.source

  return {
    label: input.use === 'reference' ? `${kind}, as a reference` : kind,
    value: input.name ? `${source} · ${input.name}` : source,
  }
}

/** Redirects to the input's file, with a fresh link where Discord's expired. */
export function inputFileUrl(jobId: string, ref: string): string {
  return `/api/generation/jobs/${encodeURIComponent(jobId)}/inputs/${encodeURIComponent(ref)}`
}

export function muapiUrl(requestId: string): string {
  return `https://muapi.ai/predictions/${encodeURIComponent(requestId)}`
}

/**
 * The cost column: what the job counts toward the cap. `~` marks a price not
 * charged yet. Failed and expired jobs count nothing, and so does a cancelled
 * one MuAPI never accepted.
 */
export function costLabel(
  job: Pick<GenerationJobView, 'status' | 'estimatedCostUsd' | 'submittedAt'>,
): string {
  const { status, estimatedCostUsd, submittedAt } = job
  if (status === 'failed' || status === 'expired') return formatUsd(0)
  if (status === 'cancelled' && !submittedAt) return formatUsd(0)
  if (estimatedCostUsd === null) return '—'

  const price = formatUsd(estimatedCostUsd)
  return status === 'awaiting_confirmation' || status === 'waiting'
    ? `~${price}`
    : price
}

/** `just now`, `6m ago`, `3h ago`, `2d ago`. */
export function ago(iso: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - Date.parse(iso)) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

/** Hour and minute in the browser's locale. */
export function formatClock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** The clock time today, the date before that. */
export function clockOrDate(iso: string, now: Date): string {
  const date = new Date(iso)
  return date.toDateString() === now.toDateString()
    ? formatClock(iso)
    : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}

export function timestamp(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/** A link without its scheme, for a narrow column. */
export function shortUrl(url: string): string {
  return url.replace(/^https?:\/\//, '')
}

export type JobOutcome =
  | { kind: 'result'; url: string; more: number }
  | { kind: 'error'; text: string }
  | { kind: 'note'; text: string }

/** Where a job ended up: its result, its error, or why it never ran. */
export function jobOutcome(
  job: Pick<GenerationJobView, 'status' | 'outputs' | 'error'>,
): JobOutcome | null {
  const [first] = job.outputs
  if (first) {
    return {
      kind: 'result',
      url: first.publicUrl,
      more: job.outputs.length - 1,
    }
  }
  if (job.error) return { kind: 'error', text: job.error }
  if (job.status === 'expired') {
    return {
      kind: 'note',
      text: 'Nobody said yes within 30 minutes, so the job never started.',
    }
  }
  if (job.status === 'cancelled') {
    return { kind: 'note', text: 'Cancelled before it finished.' }
  }
  return null
}

/**
 * `Step 1 of 2` for a job in a chain. The total comes from the steps loaded so
 * far, so it is left off when only this step (or an earlier one) is here.
 */
export function stepLabel(
  job: Pick<GenerationJobView, 'chainId' | 'stepIndex'>,
  loaded: readonly Pick<GenerationJobView, 'chainId' | 'stepIndex'>[],
): string | null {
  if (!job.chainId) return null

  const steps = loaded.filter(other => other.chainId === job.chainId)
  const step = job.stepIndex + 1
  const total = Math.max(step, ...steps.map(other => other.stepIndex + 1))

  return steps.length > 1 ? `Step ${step} of ${total}` : `Step ${step}`
}

export function stepNote(
  job: Pick<
    GenerationJobView,
    'status' | 'stepIndex' | 'submittedAt' | 'completedAt'
  >,
): string {
  if (job.status === 'waiting') {
    return `Starts when step ${job.stepIndex} is done`
  }
  if (job.status === 'completed' && job.completedAt) {
    return `Finished ${timestamp(job.completedAt)}`
  }
  if (job.submittedAt) return `Started ${timestamp(job.submittedAt)}`
  return 'Not started'
}

/**
 * What the confirm dialog says, which depends on whether MuAPI has the job.
 * Cancelling one step of a chain cancels them all, so `steps` is its chain;
 * leave it out while that is unknown.
 */
export function cancelCopy(
  job: Pick<GenerationJobView, 'status' | 'userName' | 'taskType' | 'chainId'>,
  steps?: readonly Pick<GenerationJobView, 'status'>[],
): { title: string; body: string } {
  const who = job.userName
  const task = TASK_LABELS[job.taskType].toLowerCase()
  const chain = job.chainId ? ' The rest of its chain stops too.' : ''

  let spend = `Nothing has been sent to MuAPI, so it won’t count toward ${who}’s cap.`
  if ([job, ...(steps ?? [])].some(step => step.status === 'submitted')) {
    spend = `MuAPI may still bill work it already started, so it still counts toward ${who}’s cap.`
  } else if (job.chainId && !steps) {
    spend = `If MuAPI has already started a step of that chain, it may still bill it, and it would still count toward ${who}’s cap.`
  }

  return {
    title: `Cancel ${who}’s ${task}?`,
    body: `It stops now.${chain} ${spend}`,
  }
}
