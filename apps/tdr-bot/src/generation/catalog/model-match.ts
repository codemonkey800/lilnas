/**
 * Which models a request may use, and which one a name means. Every path that
 * names models (a named model, the default, alternatives, chains and listings)
 * goes through here, so they all offer the same ones. Pure: it is handed the
 * catalog.
 */
import { OUTPUT_KIND, TaskType } from 'src/generation/generation.types'
import {
  placeMedia,
  SuppliedMedia,
  unfillableFields,
} from 'src/generation/request/request-builder'

import { isSpecialJob, ModelJob, SpecialJob } from './job-labels'
import type { CatalogModel } from './muapi-catalog.service'

/** What is asked for: a general job, or a special one, on the given media. */
export interface ModelRequest {
  taskType: TaskType
  /** Set only when the user asked for one. */
  specialJob?: SpecialJob | null
  supplied?: SuppliedMedia[]
}

export type Resolution =
  | { kind: 'exact'; model: CatalogModel }
  /** Two or more that all fit, cheapest first. */
  | { kind: 'ambiguous'; candidates: CatalogModel[] }
  /** Nothing by that name does the job; `candidates` of its family that do. */
  | {
      kind: 'none'
      /** Whether models by that name exist at all. */
      known: boolean
      /** Why, when the name was one model's exact name. */
      misfit?: { model: CatalogModel; why: string }
      candidates: CatalogModel[]
      /** Every other model that does the job. */
      others: CatalogModel[]
    }

const byPriceThenName = (a: CatalogModel, b: CatalogModel) =>
  a.costUsd - b.costUsd || a.name.localeCompare(b.name)

/* -------------------------------------------------------------------------- */
/* Words                                                                      */
/* -------------------------------------------------------------------------- */

const JOB_PHRASES: [RegExp, string][] = [
  [/\btext[\s-]+(to|2)[\s-]+image\b/g, 't2i'],
  [/\bimage[\s-]+(to|2)[\s-]+image\b/g, 'i2i'],
  [/\btext[\s-]+(to|2)[\s-]+video\b/g, 't2v'],
  [/\bimage[\s-]+(to|2)[\s-]+video\b/g, 'i2v'],
  [/\bvideo[\s-]+(to|2)[\s-]+video\b/g, 'v2v'],
]

/**
 * Words that say what to do rather than which model. The request already knows
 * the job, so a name that only matches without them still counts.
 */
const JOB_WORDS = new Set(
  't2i i2i t2v i2v v2v edit edits editing editor image images picture photo video videos animate animation generate generator generation model models ai the a an version with using'.split(
    ' ',
  ),
)

/** "4.0" and "02" are 4 and 2. */
const version = (text: string) =>
  text.replace(/^0+(?=\d)/, '').replace(/(\.0+)+$/, '')

/**
 * The words and versions of a name: "wan2.7-image-edit" is wan, 2.7, image,
 * edit; "kling-v2.1" and "kling 2.1" are the same. A version split by a dash
 * counts as its first part and as a whole: "nano-banana-2-1" is 2 and 2.1.
 */
export function wordsOf(text: string): string[] {
  let plain = text.toLowerCase()
  for (const [phrase, short] of JOB_PHRASES) {
    plain = plain.replace(phrase, short)
  }

  const words: string[] = []
  let last: string | null = null
  for (const chunk of plain.match(/[a-z0-9]+(?:\.\d+)*/g) ?? []) {
    if (/^\d+$/.test(chunk) && last !== null) {
      words.push(`${last}.${chunk}`)
      last = null
      continue
    }
    last = null
    if (/^[a-z]2[a-z]$/.test(chunk)) words.push(chunk)
    else if (/^v\d/.test(chunk)) words.push(version(chunk.slice(1)))
    // o1, h3, q2: a version with a letter of its own
    else if (/^[a-z]\d+(\.\d+)*$/.test(chunk)) words.push(chunk)
    else {
      const parts = chunk.match(/\d+(?:\.\d+)*[a-z]*|[a-z]+/g) ?? []
      words.push(...parts.map(version))
      if (/^\d+$/.test(parts.at(-1) ?? '')) last = parts.at(-1)!
    }
  }
  return words
}

const joined = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

const isNumber = (word: string) => /^\d/.test(word)

/** Exactly that word, or that version. */
const strictly = (word: string, model: CatalogModel) =>
  wordsOf(model.name).includes(word)

/** Also a version's start ("2" of 2.7 or q2) and run-together words. */
const loosely = (word: string, model: CatalogModel) => {
  const words = wordsOf(model.name)
  return isNumber(word)
    ? words.some(other => {
        const number = other.replace(/^[a-z](?=\d)/, '')
        return number === word || number.startsWith(`${word}.`)
      })
    : words.includes(word) ||
        (word.length >= 3 && joined(model.name).includes(word))
}

/** Also MuAPI's own family name, which differs from the model's now and then. */
const byFamily = (word: string, model: CatalogModel) =>
  loosely(word, model) || wordsOf(model.family).includes(word)

const TESTS = [strictly, loosely, byFamily]

/**
 * The models a name could mean, in the strictest reading that finds any: "kling
 * 3" is Kling 3 and never Kling O3, even for a job only O3 does. The second
 * group, if there is one, leaves out the words that only say the job.
 */
function readings(models: CatalogModel[], words: string[]): CatalogModel[][] {
  const naming = words.filter(word => !JOB_WORDS.has(word))
  const queries = naming.length < words.length ? [words, naming] : [words]

  for (const test of TESTS) {
    const found = queries
      .filter(query => query.length > 0)
      .map(query =>
        models.filter(model => query.every(word => test(word, model))),
      )
      .filter(group => group.length > 0)
    if (found.length > 0) return found
  }
  return []
}

/** False for "a video edit model": it says the job and names no model. */
export const namesModel = (query: string) =>
  wordsOf(query).some(word => !JOB_WORDS.has(word))

/* -------------------------------------------------------------------------- */
/* Families                                                                   */
/* -------------------------------------------------------------------------- */

/** Who hosts it, which nobody means by the family. */
const VENDORS = /^(bytedance|openai|google)-/

/** Families whose name is two words. */
const TWO_WORDS =
  /^(nano-banana|happy-horse|gpt-image|mai-image|muse-image|muse-video|z-image|grok-imagine|gemini-omni|motion-graphics|perfect-pony|ai-[a-z]+)(?=-|$)/

/**
 * The family by the words of the name. MuAPI's own family field splits "nano
 * banana" into `nano` and `nano-banana-3`, so it is not used.
 */
export function familyOf(name: string): string {
  const plain = name.toLowerCase().replace(VENDORS, '')
  return (
    TWO_WORDS.exec(plain)?.[0].replace('-', ' ') ??
    /^[a-z]+/.exec(plain)?.[0] ??
    plain
  )
}

/* -------------------------------------------------------------------------- */
/* Which models do the job                                                    */
/* -------------------------------------------------------------------------- */

/** Versions of a model that few people want, left out unless named. */
const VARIANTS = ['spicy', 'intl', 'vip', '480p', '720p', '1080p', '4k']

/** The variant words of a model the query did not ask for. */
const unasked = (model: CatalogModel, asked: string[]) => {
  const words = wordsOf(model.name)
  return VARIANTS.some(word => words.includes(word) && !asked.includes(word))
}

/** Leaves the unasked variants out, unless there is nothing else. */
function withoutVariants(
  models: CatalogModel[],
  asked: string[] = [],
): { shown: CatalogModel[]; hidden: number } {
  const plain = models.filter(model => !unasked(model, asked))
  return plain.length > 0
    ? { shown: plain, hidden: models.length - plain.length }
    : { shown: models, hidden: 0 }
}

/** False when the bot can never supply what it needs, or use what it makes. */
export const offerable = (model: CatalogModel) =>
  model.job !== 'never' && unfillableFields(model.spec).length === 0

const isGeneral = (model: CatalogModel) => model.job === model.taskType

/** Every request has a prompt; a model without the field would ignore it. */
const takesPrompt = (model: CatalogModel) =>
  model.inputFields.includes('prompt')

/** The jobs an image-to-video model must be labelled with, by its pictures. */
function animateJobs(supplied: SuppliedMedia[]): ModelJob[] {
  const pictures = supplied.filter(item => item.kind === 'image')
  const sources = pictures.filter(item => item.use === 'source').length

  if (sources < pictures.length || sources > 2) return ['reference-to-video']
  return sources === 2
    ? ['start-end-frame', 'image-to-video']
    : ['image-to-video']
}

/** Takes a last frame: in a field for it, or as the second of just two. */
const takesEndFrame = (model: CatalogModel) =>
  model.job === 'start-end-frame' ||
  model.spec.fields.some(
    field =>
      field.endFrame ||
      (field.media?.kind === 'image' &&
        field.media.list &&
        field.maxItems === 2),
  )

/** Whether the model's label is the job asked for, whatever its media. */
function doesJob(model: CatalogModel, request: ModelRequest): boolean {
  if (OUTPUT_KIND[model.taskType] !== OUTPUT_KIND[request.taskType]) {
    return false
  }
  if (request.specialJob && request.specialJob !== 'start-end-frame') {
    return model.job === request.specialJob
  }
  if (request.specialJob || request.taskType === 'image-to-video') {
    const jobs = request.specialJob
      ? (['start-end-frame', 'image-to-video'] as const)
      : animateJobs(request.supplied ?? [])
    return (
      model.job !== null &&
      (jobs as readonly ModelJob[]).includes(model.job) &&
      (!(jobs as readonly ModelJob[]).includes('start-end-frame') ||
        takesEndFrame(model))
    )
  }
  return model.job === request.taskType
}

/**
 * Why the model cannot do this at all, whatever its label says ("takes no
 * source image"); null when it can. This is the test for a model the user
 * named in full.
 */
export function misfitOf(
  model: CatalogModel,
  { taskType, supplied = [] }: ModelRequest,
): string | null {
  const made = OUTPUT_KIND[model.taskType]
  if (made !== OUTPUT_KIND[taskType])
    return `makes ${made}s, not ${OUTPUT_KIND[taskType]}s`

  const placement = placeMedia(model.spec, supplied)
  if (!placement.ok) return placement.reasons.join(' and ')
  if (model.job === 'never') return "needs something this bot can't give it"

  // Some schemas mark the picture optional that the model is all about.
  const has = (kind: 'image' | 'video') =>
    supplied.some(item => item.kind === kind)
  const works = isGeneral(model) ? model.taskType : null
  if (works === 'video-to-video' && !has('video')) return 'needs a source video'
  if (
    (works === 'image-to-image' || works === 'image-to-video') &&
    !has('image')
  ) {
    return 'needs a source image'
  }
  return null
}

/** Whether the model is offered for the request without being named in full. */
export const fits = (model: CatalogModel, request: ModelRequest) =>
  offerable(model) &&
  doesJob(model, request) &&
  (isSpecialJob(model.job) || takesPrompt(model)) &&
  misfitOf(model, request) === null

/** Every model for the request, cheapest first, without the odd variants. */
export const fittingModels = (models: CatalogModel[], request: ModelRequest) =>
  withoutVariants(models.filter(model => fits(model, request))).shown.sort(
    byPriceThenName,
  )

/** A special model named by its family alone: "topaz" can only mean one job. */
const namedSpecial = (found: CatalogModel[], request: ModelRequest) => {
  const usable = found.filter(offerable)
  return usable.length > 0 && usable.every(model => isSpecialJob(model.job))
    ? usable.filter(model => misfitOf(model, request) === null)
    : []
}

/** The models the words mean that do the job, cheapest first. */
function fittingByName(
  models: CatalogModel[],
  words: string[],
  request: ModelRequest,
): CatalogModel[] {
  for (const found of readings(models, words)) {
    const fitting = found.filter(model => fits(model, request))
    const usable = fitting.length > 0 ? fitting : namedSpecial(found, request)
    if (usable.length > 0) {
      return withoutVariants(usable, words).shown.sort(byPriceThenName)
    }
  }
  return []
}

/** The same family's models for the request. */
const relatives = (
  models: CatalogModel[],
  name: string,
  request: ModelRequest,
) =>
  fittingModels(models, request).filter(
    model => model.name !== name && familyOf(model.name) === familyOf(name),
  )

/** Special jobs that an ordinary model can also be asked for in the prompt. */
const PROMPTABLE: ReadonlySet<SpecialJob> = new Set<SpecialJob>([
  'remove-background',
  'remove-watermark',
  'extend',
  'reframe',
  'effects',
  'retouch',
  'same-subject',
  'blend',
  'product-shot',
  'long-image',
  'image-set',
])

/**
 * The model a user's words mean. A full catalog name is that model, if it can
 * do the job. Anything looser is every model with those words that does the
 * job: one is used, more are asked about.
 */
export function resolveModel(
  models: CatalogModel[],
  query: string,
  request: ModelRequest,
): Resolution {
  const found = resolveFor(models, query, request)
  if (found.kind !== 'none' || !request.specialJob) return found

  // "remove the background with nano banana": an ordinary editor can be told to
  if (!PROMPTABLE.has(request.specialJob)) return found
  const general = resolveFor(models, query, { ...request, specialJob: null })
  return general.kind === 'none' ? found : general
}

function resolveFor(
  models: CatalogModel[],
  query: string,
  request: ModelRequest,
): Resolution {
  const typed = query.trim().toLowerCase()
  const exact = models.find(model => model.name.toLowerCase() === typed)
  const others = (except: CatalogModel[]) =>
    fittingModels(models, request).filter(model => !except.includes(model))

  if (exact) {
    const why = misfitOf(exact, request)
    if (!why) return { kind: 'exact', model: exact }

    const candidates = relatives(models, exact.name, request)
    return {
      kind: 'none',
      known: true,
      misfit: { model: exact, why },
      candidates,
      others: others(candidates),
    }
  }

  const words = [...new Set(wordsOf(query))]
  const found = fittingByName(models, words, request)
  if (found.length === 1) return { kind: 'exact', model: found[0] }
  if (found.length > 1) return { kind: 'ambiguous', candidates: found }

  // "veo 3 lite" has no editor: try "veo 3", then "veo".
  let candidates: CatalogModel[] = []
  for (let end = words.length - 1; end > 0 && candidates.length === 0; end--) {
    const fewer = words.slice(0, end)
    if (!fewer.some(word => !JOB_WORDS.has(word))) break
    candidates = fittingByName(models, fewer, request)
  }
  return {
    kind: 'none',
    known: readings(models, words).length > 0,
    candidates,
    others: others(candidates),
  }
}

/** Models shown from other families when the model's own has none. */
const OTHER_FAMILIES_SHOWN = 3

/**
 * What to offer when `name` cannot take the media: all of its family that can,
 * else the cheapest few of the rest. `more` counts those not shown.
 */
export function alternativesTo(
  models: CatalogModel[],
  name: string,
  request: ModelRequest,
): { models: CatalogModel[]; more: number } {
  const family = relatives(models, name, request)
  if (family.length > 0) return { models: family, more: 0 }

  const others = fittingModels(models, request).filter(
    model => model.name !== name,
  )
  return {
    models: others.slice(0, OTHER_FAMILIES_SHOWN),
    more: Math.max(0, others.length - OTHER_FAMILIES_SHOWN),
  }
}

/* -------------------------------------------------------------------------- */
/* Listings                                                                   */
/* -------------------------------------------------------------------------- */

export interface ListingRequest {
  taskType: TaskType | null
  specialJob?: SpecialJob | null
  query: string | null
}

/**
 * The models for "what ... models are there": the general ones of a kind, or
 * those of a special job when that is what was asked about. `hidden` counts
 * the variants left out.
 */
export function modelsToList(
  models: CatalogModel[],
  { taskType, specialJob, query }: ListingRequest,
): { models: CatalogModel[]; hidden: number } {
  const usable = models.filter(model => offerable(model) && model.job !== null)
  const kinds = usable.filter(model =>
    specialJob
      ? model.job === specialJob
      : isGeneral(model) && (!taskType || model.taskType === taskType),
  )
  const ofKind =
    specialJob && taskType
      ? kinds.filter(
          model => OUTPUT_KIND[model.taskType] === OUTPUT_KIND[taskType],
        )
      : kinds
  // a kind of result the job does not come in: the job is what they asked for
  const pool = ofKind.length > 0 ? ofKind : kinds

  // "edit" on its own says the kind, which the pool already is
  const words =
    query && (namesModel(query) || !(taskType || specialJob))
      ? [...new Set(wordsOf(query))]
      : []
  if (words.length === 0) return settle(pool, words)

  const byName = readings(pool, words)[0]
  if (byName) return settle(byName, words)

  // "topaz models": nothing general by that name, so show what there is
  const special = readings(usable, words)[0] ?? []
  if (!specialJob && special.length > 0 && !special.some(isGeneral)) {
    return settle(special, words)
  }
  return settle(
    pool.filter(model => {
      const text = wordsOf(model.description)
      return words.every(word => text.includes(word))
    }),
    words,
  )
}

function settle(models: CatalogModel[], asked: string[]) {
  const { shown, hidden } = withoutVariants(models, asked)
  return { models: shown.sort(byPriceThenName), hidden }
}
