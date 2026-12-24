/**
 * The media of a request: how it is listed for the plan step, which of it the
 * request uses, what that makes the task, whether a model can take it, and how
 * the fill step hears about it. Pure; nothing here puts a URL in a prompt.
 */
import {
  GenerationInput,
  MediaKind,
  OUTPUT_KIND,
  TaskType,
} from 'src/generation/generation.types'
import type { GenerationJob } from 'src/generation/jobs/generation-jobs.repository'
import {
  ModelInputSpec,
  placeMedia,
  Placement,
  SuppliedMedia,
} from 'src/generation/request/request-builder'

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

/** The inputs as files to place, each standing in by its ref. */
export const suppliedOf = (inputs: GenerationInput[]): SuppliedMedia[] =>
  inputs.map(input => ({
    kind: mediaKind(input),
    use: input.use ?? 'source',
    url: input.ref,
  }))

/** Where each input goes in the model's request, by its ref. */
export const placeInputs = (spec: ModelInputSpec, inputs: GenerationInput[]) =>
  placeMedia(spec, suppliedOf(inputs))

/** A ref, with the file name when it has one that is not a link. */
const label = (input: GenerationInput) =>
  input.source === 'attachment' ||
  input.source === 'reply' ||
  input.source === 'history'
    ? `${input.ref} ${oneLine(input.name ?? '', NAME_CHARS)}`.trim()
    : input.ref

/**
 * What the request carries, for the fill step. Pictures are numbered by the
 * list `placement` puts them in, which is the order the model sees; one with a
 * field of its own has no number. Null without inputs.
 */
export function describeCarried(
  inputs: GenerationInput[],
  placement: Extract<Placement, { ok: true }>,
): string | null {
  const listed = Object.values(placement.media).find(
    (value): value is string[] =>
      Array.isArray(value) &&
      inputs.some(
        input => mediaKind(input) === 'image' && value.includes(input.ref),
      ),
  )
  const show = (input: GenerationInput) => {
    const index = listed?.indexOf(input.ref) ?? -1
    return index < 0 ? label(input) : `@image${index + 1} is ${label(input)}`
  }
  const part = (name: string, items: GenerationInput[]) =>
    items.length > 0
      ? [`${name}: ${items.length} (${items.map(show).join(', ')})`]
      : []

  const images = inputs.filter(input => mediaKind(input) === 'image')
  const parts = [
    ...part(
      'source video',
      inputs.filter(input => mediaKind(input) === 'video'),
    ),
    ...part(
      'source image',
      images.filter(input => !isReference(input)),
    ),
    ...part('reference images', images.filter(isReference)),
  ]
  return parts.length > 0 ? parts.join('; ') : null
}
