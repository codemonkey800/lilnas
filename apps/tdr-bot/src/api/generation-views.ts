import type { JobStatus } from 'src/generation/generation.types'
import type { GenerationJob } from 'src/generation/jobs/generation-jobs.repository'

import type { GenerationJobView } from './api.types'
import type { ReminderResolver as NameResolver } from './reminder-views'

/** The statuses `GenerationService.cancel` accepts. */
const CANCELLABLE_STATUSES: readonly JobStatus[] = [
  'awaiting_confirmation',
  'preparing',
  'waiting',
  'submitted',
]

export function isCancellable(status: JobStatus): boolean {
  return CANCELLABLE_STATUSES.includes(status)
}

const iso = (date: Date | null): string | null => date?.toISOString() ?? null

function toBody(body: unknown): Record<string, unknown> | null {
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null
}

/**
 * Maps a job to its API shape. Fields are picked one by one: the row also holds
 * storage keys and source links that the admin page has no use for.
 */
export function toGenerationJobView(
  job: GenerationJob,
  resolve: NameResolver,
): GenerationJobView {
  return {
    id: job.id,
    status: job.status,
    taskType: job.taskType,
    model: job.model,
    userId: job.userId,
    userName: resolve.userName(job.userId) ?? (job.userName || job.userId),
    channelId: job.channelId,
    channelName: resolve.channelName(job.channelId),
    promptSummary: job.promptSummary,
    estimatedCostUsd: job.estimatedCostUsd,
    costNote: job.costNote,
    inputs: job.inputs.map(input => ({
      ref: input.ref,
      kind: input.kind,
      source: input.source,
      use: input.use ?? null,
      name: input.name ?? null,
    })),
    body: toBody(job.body),
    outputs: job.outputs.map(output => ({
      publicUrl: output.publicUrl,
      kind: output.kind,
      sizeBytes: output.sizeBytes,
    })),
    error: job.error,
    chainId: job.chainId,
    stepIndex: job.stepIndex,
    createdAt: job.createdAt.toISOString(),
    submittedAt: iso(job.submittedAt),
    completedAt: iso(job.completedAt),
    cancellable: isCancellable(job.status),
  }
}
