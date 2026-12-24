/**
 * The media of a request: how it is listed for the plan step, which of it the
 * request uses, what that makes the task, whether a model can take it, and how
 * the fill step hears about it. Pure; nothing here puts a URL in a prompt.
 */
import type { CatalogModel } from 'src/generation/catalog/muapi-catalog.service'
import {
  GenerationInput,
  MediaKind,
  OUTPUT_KIND,
  TaskType,
} from 'src/generation/generation.types'
import type { GenerationJob } from 'src/generation/jobs/generation-jobs.repository'
import { mediaCapacityFromList } from 'src/generation/request/request-builder'

import type { Plan } from './schemas'

/** URLs and bare web addresses; no LLM request or reply field may carry one. */
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+/gi

/** Longest file name or earlier prompt quoted in a prompt. */
const NAME_CHARS = 60
const SUMMARY_CHARS = 100

export const stripUrls = (text: string) =>
  text.replace(URL_PATTERN, ' ').replace(/ {2,}/g, ' ').trim()

/** User-controlled text as one short line of a prompt. */
const oneLine = (text: string, max: number) =>
  stripUrls(text.replace(/[<>"\r\n]+/g, ' '))
    .replace(/\s+/g, ' ')
    .slice(0, max)

/** A video page link stands for the video behind it. */
const mediaKind = (input: GenerationInput): MediaKind =>
  input.kind === 'image' ? 'image' : 'video'

const isReference = (input: GenerationInput) => input.use === 'reference'

function ago(from: Date, now: number): string {
  const minutes = Math.floor((now - from.getTime()) / 60_000)
  if (minutes < 1) return 'just now'
  const [count, unit] =
    minutes < 60
      ? [minutes, 'minute']
      : minutes < 24 * 60
        ? [Math.floor(minutes / 60), 'hour']
        : [Math.floor(minutes / (24 * 60)), 'day']
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`
}

/** The host, plus the file name when the link is to a file; never the URL. */
function shortLink(input: GenerationInput): string {
  const { hostname, pathname } = new URL(input.url ?? '')
  const file = pathname.split('/').filter(Boolean).at(-1)
  return input.kind !== 'page' && file
    ? `${hostname}/…/${oneLine(file, NAME_CHARS)}`
    : `${hostname}/…`
}

/** "made 3 minutes ago with z-image-turbo: 'a fox in snow'". */
function madeBy(
  input: GenerationInput,
  job: GenerationJob | null | undefined,
  now: number,
): string {
  if (!job) return `made with ${oneLine(input.name ?? '', SUMMARY_CHARS)}`

  const summary = oneLine(job.promptSummary ?? '', SUMMARY_CHARS)
  const when = ago(job.completedAt ?? job.createdAt, now)
  return `made ${when} with ${job.model}${summary ? `: '${summary}'` : ''}`
}

/** One line of the plan prompt's input list; `job` is a result's job. */
export function describeInput(
  input: GenerationInput,
  job: GenerationJob | null | undefined,
  now: number,
): string {
  const kind = input.kind === 'page' ? 'video page' : input.kind
  const head = `${input.ref} ${kind}`
  const name = oneLine(input.name ?? '', NAME_CHARS)

  switch (input.source) {
    case 'link':
    case 'page':
      return `${head} link ${shortLink(input)}`
    case 'result':
      return input.ref.startsWith('R')
        ? `${head} on the message being replied to, ${madeBy(input, job, now)}`
        : `${head} ${madeBy(input, job, now)}`
    case 'reply':
      return `${head} ${name} (on the message being replied to)`
    case 'history':
      return `${head} ${name} (attached by this user earlier)`
    default:
      return `${head} ${name} (attached)`
  }
}

/**
 * The inputs the plan chose, with `use` set: refs that are not in the list are
 * dropped, as are repeats. Sources come first, then references, which is the
 * order they are placed in. A video that is only a "reference", with nothing
 * else to work on, is the thing being worked on.
 */
export function chooseInputs(
  chosen: Plan['inputs'],
  available: GenerationInput[],
): GenerationInput[] {
  const byRef = new Map(available.map(input => [input.ref, input]))
  const seen = new Set<string>()
  const inputs: GenerationInput[] = []

  for (const { ref, use } of chosen) {
    const input = byRef.get(ref)
    // A replied-to result is listed under R and P: one file, taken once.
    const file = input?.url ?? input?.ref
    if (!input || !file || seen.has(file)) continue
    seen.add(file)
    inputs.push({ ...input, use })
  }

  const hasSource = inputs.some(input => !isReference(input))
  const settled = hasSource
    ? inputs
    : inputs.map(input =>
        mediaKind(input) === 'video'
          ? { ...input, use: 'source' as const }
          : input,
      )

  const rank = (input: GenerationInput) => {
    const video = mediaKind(input) === 'video'
    if (!isReference(input)) return video ? 0 : 1
    return video ? 3 : 2
  }
  return settled.toSorted((a, b) => rank(a) - rank(b))
}

/** The task the chosen inputs make it, whatever the plan said. */
export function settleTaskType(
  inputs: GenerationInput[],
  asked: TaskType,
): TaskType {
  const video = OUTPUT_KIND[asked] === 'video'
  const sources = inputs.filter(input => !isReference(input))

  if (sources.some(input => mediaKind(input) === 'video')) {
    return 'video-to-video'
  }
  if (inputs.length > 0) return video ? 'image-to-video' : 'image-to-image'
  return video ? 'text-to-video' : 'text-to-image'
}

/** How many of each kind the inputs are. */
export function mediaNeed(
  inputs: GenerationInput[],
): Record<MediaKind, number> {
  const need = { image: 0, video: 0 }
  for (const input of inputs) need[mediaKind(input)] += 1
  return need
}

/** Every request has a prompt, so a model without one would ignore it. */
export const takesPrompt = (model: CatalogModel) =>
  model.inputFields.includes('prompt')

/**
 * What does not fit between the model and the inputs, judged from its catalog
 * entry ("takes a video but no reference images"); null when it can take them.
 */
export function misfitOf(
  model: CatalogModel,
  inputs: GenerationInput[],
): string | null {
  const capacity = mediaCapacityFromList(model)
  const videos = inputs.filter(input => mediaKind(input) === 'video')
  const sourceVideos = videos.filter(input => !isReference(input))
  const images = inputs.length - videos.length
  const parts: string[] = []

  if (videos.length > sourceVideos.length) {
    parts.push('takes no reference videos')
  }
  if (sourceVideos.length > Math.min(capacity.video.max, 1)) {
    parts.push(
      capacity.video.max === 0 ? 'takes no video' : 'takes only one video',
    )
  }
  if (images > capacity.image.max) {
    if (capacity.image.max > 0) {
      const max = capacity.image.max
      parts.push(`takes at most ${max} image${max === 1 ? '' : 's'}`)
    } else {
      parts.push(
        sourceVideos.length > 0 && capacity.video.max > 0
          ? 'takes a video but no reference images'
          : 'takes no images',
      )
    }
  }
  if (capacity.video.required && sourceVideos.length === 0) {
    parts.push('needs a video')
  }
  if (capacity.image.required && images === 0) parts.push('needs an image')

  return parts.length > 0 ? parts.join(' and ') : null
}

/** A ref, with the file name when it has one that is not a link. */
const label = (input: GenerationInput) =>
  input.source === 'attachment' ||
  input.source === 'reply' ||
  input.source === 'history'
    ? `${input.ref} ${oneLine(input.name ?? '', NAME_CHARS)}`.trim()
    : input.ref

/**
 * What the request carries and in what order, for the fill step. With
 * `sourceInList` the model takes its source image in the same list as the
 * references, so the source is the list's first image. Null without inputs.
 */
export function describeCarried(
  inputs: GenerationInput[],
  sourceInList: boolean,
): string | null {
  const videos = inputs.filter(input => mediaKind(input) === 'video')
  const images = inputs.filter(input => mediaKind(input) === 'image')
  const sources = images.filter(input => !isReference(input))
  const references = images.filter(isReference)
  const parts: string[] = []
  let next = 1
  const numbered = (items: GenerationInput[]) =>
    items.map(input => `@image${next++} is ${label(input)}`).join(', ')

  if (videos.length > 0) {
    parts.push(
      `source video: ${videos.length} (${videos.map(label).join(', ')})`,
    )
  }
  if (sources.length > 0) {
    parts.push(
      `source image: ${sources.length} (${sourceInList ? numbered(sources) : sources.map(label).join(', ')})`,
    )
  }
  if (references.length > 0) {
    parts.push(
      `reference images: ${references.length}, in this order: ${numbered(references)}`,
    )
  }

  return parts.length > 0 ? parts.join('; ') : null
}
