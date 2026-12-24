import {
  MUAPI_CATEGORY,
  TASK_TYPES,
  TaskType,
} from 'src/generation/generation.types'
import type { MuapiModelDetail } from 'src/generation/muapi/muapi.schemas'
import { fieldSurprises } from 'src/generation/request/field-roles'
import {
  parseInputSpec,
  placeMedia,
  SuppliedMedia,
  unfillableFields,
} from 'src/generation/request/request-builder'

import { jobOf } from './job-labels'

/** What each general job always has to work with. */
const JOB_MEDIA: Record<TaskType, SuppliedMedia[]> = {
  'text-to-image': [],
  'image-to-image': [{ kind: 'image', use: 'source', url: 'A1' }],
  'text-to-video': [],
  'image-to-video': [{ kind: 'image', use: 'source', url: 'A1' }],
  'video-to-video': [{ kind: 'video', use: 'source', url: 'A1' }],
}

/** Schema oddities that have been looked at and do no harm. */
const KNOWN_ODDITIES = new Set([
  // its video_url is described as an image; the model is never offered
  'add-video-watermark.video_url',
])

const isTaskType = (job: string): job is TaskType =>
  (TASK_TYPES as readonly string[]).includes(job)

const CATEGORIES = new Set(Object.values(MUAPI_CATEGORY))

/**
 * What the bot's own tables get wrong or do not know about one model; empty
 * when all is well. Run over the live catalog by `pnpm audit:models`.
 */
export function auditModel(detail: MuapiModelDetail): string[] {
  if (
    !detail.enabled ||
    detail.comingSoon ||
    !CATEGORIES.has(detail.category)
  ) {
    return []
  }
  const problems = fieldSurprises(detail.properties, detail.category)
    .filter(({ field }) => !KNOWN_ODDITIES.has(`${detail.name}.${field}`))
    .map(({ field, problem }) => `field ${field}: ${problem}`)

  const job = jobOf(detail)
  if (!job) {
    return [...problems, `no job label (${detail.category})`]
  }

  const spec = parseInputSpec(detail)
  const unfillable = unfillableFields(spec)
  if (job !== 'never' && unfillable.length > 0) {
    problems.push(
      `labelled ${job}, but needs ${unfillable.join(', ')}: label it never`,
    )
  } else if (isTaskType(job)) {
    const placement = placeMedia(spec, JOB_MEDIA[job])
    if (!placement.ok) {
      problems.push(
        `labelled ${job}, but it ${placement.reasons.join(' and ')}`,
      )
    }
  }
  return problems
}
