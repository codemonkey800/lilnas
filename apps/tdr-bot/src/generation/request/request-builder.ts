import type { MediaKind } from 'src/generation/generation.types'
import type {
  MuapiModel,
  MuapiModelDetail,
} from 'src/generation/muapi/muapi.schemas'

/**
 * Pure helpers that turn a MuAPI model schema and what the user supplied into
 * a request body, or say why that is not possible. No network, no Nest.
 */

export interface FieldSpec {
  name: string
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'unknown'
  required: boolean
  description?: string
  examples?: unknown[]
  enum?: unknown[]
  default?: unknown
  min?: number
  max?: number
  maxItems?: number
  /** Set when the field takes a media URL. */
  media?: { kind: MediaKind; list: boolean }
  /** An optional last-frame slot (`last_image`, `end_image_url`). */
  endFrame?: boolean
  /** Looks like media (audio, mask, a second video, …) but we cannot fill it. */
  unsupportedMedia?: boolean
}

export interface ModelInputSpec {
  model: string
  endpoint: string
  fields: FieldSpec[]
}

type Capacity = Record<MediaKind, { max: number; required: boolean }>

/** `images_list` holds this many images when the schema gives no `maxItems`. */
const DEFAULT_IMAGES_LIST_MAX = 4

const END_FRAME_FIELDS = new Set(['last_image', 'end_image_url'])
// Bare words such as `audio` are left out: happywan's `audio` is a boolean.
const UNSUPPORTED_MEDIA_NAME =
  /(_url|_urls|_list)$|^(images|videos|audios|masks|files)$/
const UNSUPPORTED_MEDIA_HINT = /image|video|audio|mask|media|file/

interface MediaClass {
  media?: { kind: MediaKind; list: boolean }
  endFrame?: boolean
  unsupportedMedia?: boolean
}

/** Decides whether a field is media, by name first and the schema's hint second. */
function classifyMedia(name: string, hint: unknown): MediaClass {
  if (name === 'video_url') return { media: { kind: 'video', list: false } }
  if (name === 'image_url') return { media: { kind: 'image', list: false } }
  if (END_FRAME_FIELDS.has(name)) {
    return { media: { kind: 'image', list: false }, endFrame: true }
  }
  if (name === 'images_list') return { media: { kind: 'image', list: true } }

  if (hint === 'video') return { media: { kind: 'video', list: false } }
  if (hint === 'image') return { media: { kind: 'image', list: false } }
  if (hint === 'images_list') return { media: { kind: 'image', list: true } }

  if (
    UNSUPPORTED_MEDIA_NAME.test(name) ||
    (typeof hint === 'string' && UNSUPPORTED_MEDIA_HINT.test(hint))
  ) {
    return { unsupportedMedia: true }
  }
  return {}
}

function fieldType(raw: unknown): FieldSpec['type'] {
  switch (typeof raw === 'string' ? raw.toLowerCase() : '') {
    case 'string':
      return 'string'
    case 'int':
    case 'integer':
      return 'integer'
    case 'number':
    case 'float':
    case 'double':
      return 'number'
    case 'boolean':
    case 'bool':
      return 'boolean'
    case 'array':
      return 'array'
    default:
      return 'unknown'
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function toFieldSpec(
  name: string,
  property: Record<string, unknown>,
  required: boolean,
): FieldSpec {
  const field: FieldSpec = {
    name,
    type: fieldType(property.type),
    required,
    ...classifyMedia(name, property.field),
  }
  if (typeof property.description === 'string' && property.description) {
    field.description = property.description
  }
  if (Array.isArray(property.examples) && property.examples.length > 0) {
    field.examples = property.examples
  }
  if (Array.isArray(property.enum) && property.enum.length > 0) {
    field.enum = property.enum
  }
  if (property.default !== undefined && property.default !== null) {
    field.default = property.default
  }
  const min = finiteNumber(property.minValue) ?? finiteNumber(property.minimum)
  if (min !== undefined) field.min = min
  const max = finiteNumber(property.maxValue) ?? finiteNumber(property.maximum)
  if (max !== undefined) field.max = max
  const maxItems = finiteNumber(property.maxItems)
  if (maxItems !== undefined) field.maxItems = maxItems
  return field
}

export function parseInputSpec(detail: MuapiModelDetail): ModelInputSpec {
  const required = new Set(
    detail.required.length > 0 ? detail.required : detail.requiredFields,
  )
  const entries = Object.entries(detail.properties)

  const fields =
    entries.length > 0
      ? entries.map(([name, property]) =>
          toFieldSpec(name, property, required.has(name)),
        )
      : // No schema came back: fall back to the list entry's field names.
        detail.inputFields.map(name =>
          toFieldSpec(name, {}, required.has(name)),
        )

  return { model: detail.name, endpoint: detail.endpoint, fields }
}

/* -------------------------------------------------------------------------- */
/* Capacity                                                                   */
/* -------------------------------------------------------------------------- */

function listMax(field: FieldSpec): number {
  return field.maxItems ?? DEFAULT_IMAGES_LIST_MAX
}

function capacityOf(fields: FieldSpec[]): Capacity {
  const taking: Capacity = {
    image: { max: 0, required: false },
    video: { max: 0, required: false },
  }

  // A required field we cannot fill makes the model unusable.
  if (fields.some(field => field.unsupportedMedia && field.required)) {
    return taking
  }

  for (const field of fields) {
    if (!field.media) continue
    const entry = taking[field.media.kind]
    entry.max += field.media.list ? listMax(field) : 1
    if (field.required) entry.required = true
  }
  return taking
}

/** How many of each kind the model accepts, and whether one is required. */
export function mediaCapacity(spec: ModelInputSpec): Capacity {
  return capacityOf(spec.fields)
}

/** The same question answered from the list entry alone (input_fields, required_fields). */
export function mediaCapacityFromList(model: MuapiModel): Capacity {
  const required = new Set(model.requiredFields)
  return capacityOf(
    model.inputFields.map(name => ({
      name,
      type: 'unknown',
      required: required.has(name),
      ...classifyMedia(name, undefined),
    })),
  )
}

/* -------------------------------------------------------------------------- */
/* Placement                                                                  */
/* -------------------------------------------------------------------------- */

export interface SuppliedMedia {
  kind: MediaKind
  use: 'source' | 'reference'
  url: string
}

export type Placement =
  | { ok: true; media: Record<string, string | string[]> }
  | { ok: false; reasons: string[] }

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

export function placeMedia(
  spec: ModelInputSpec,
  supplied: SuppliedMedia[],
): Placement {
  const model = spec.model
  const reasons: string[] = []
  const media: Record<string, string | string[]> = {}

  for (const field of spec.fields) {
    if (field.unsupportedMedia && field.required) {
      reasons.push(
        `${model} requires ${field.name}, which this bot cannot fill in`,
      )
    }
  }

  const videoField = spec.fields.find(
    f => f.media?.kind === 'video' && !f.media.list,
  )
  const imageField = spec.fields.find(
    f => f.media?.kind === 'image' && !f.media.list && !f.endFrame,
  )
  const listField = spec.fields.find(
    f => f.media?.kind === 'image' && f.media.list,
  )
  const endFields = spec.fields.filter(f => f.endFrame)

  /* Videos ----------------------------------------------------------------- */
  const sourceVideos = supplied.filter(
    m => m.kind === 'video' && m.use === 'source',
  )
  const referenceVideos = supplied.filter(
    m => m.kind === 'video' && m.use === 'reference',
  )

  if (referenceVideos.length > 0) {
    reasons.push(`${model} takes no reference videos`)
  }
  if (sourceVideos.length > 0) {
    if (!videoField) {
      reasons.push(`${model} takes no source video`)
    } else if (sourceVideos.length > 1) {
      reasons.push(`${model} takes only one source video`)
    } else {
      media[videoField.name] = sourceVideos[0].url
    }
  } else if (videoField?.required) {
    reasons.push('this model needs a source video')
  }

  /* Images ----------------------------------------------------------------- */
  const sourceImages = supplied.filter(
    m => m.kind === 'image' && m.use === 'source',
  )
  const referenceImages = supplied.filter(
    m => m.kind === 'image' && m.use === 'reference',
  )
  const [source, ...extraSources] = sourceImages
  const references = [...extraSources, ...referenceImages]

  const listCapacity = listField ? listMax(listField) : 0
  const totalSlots = (imageField ? 1 : 0) + listCapacity + endFields.length
  const listUrls: string[] = []
  const freeEndFields = [...endFields]
  let sourcePlaced = false

  if (source) {
    if (imageField) {
      media[imageField.name] = source.url
      sourcePlaced = true
    } else if (listField && listCapacity > 0) {
      listUrls.push(source.url)
      sourcePlaced = true
    } else if (freeEndFields.length > 0) {
      media[freeEndFields.shift()!.name] = source.url
      sourcePlaced = true
    } else {
      reasons.push(`${model} takes no source image`)
    }
  }

  // With no source image, a required `image_url` takes the first reference.
  const queue = [...references]
  if (!source && imageField?.required && queue.length > 0) {
    media[imageField.name] = queue.shift()!.url
  }

  let leftover = 0
  for (const reference of queue) {
    if (listField && listUrls.length < listCapacity) {
      listUrls.push(reference.url)
    } else if (imageField && !listField && !(imageField.name in media)) {
      media[imageField.name] = reference.url
    } else if (freeEndFields.length > 0) {
      media[freeEndFields.shift()!.name] = reference.url
    } else {
      leftover += 1
    }
  }

  if (leftover > 0) {
    const allowed = totalSlots - (sourcePlaced ? 1 : 0)
    reasons.push(
      allowed <= 0
        ? `${model} takes no reference images`
        : `${model} takes at most ${plural(allowed, 'reference image')}`,
    )
  }

  if (listField && listUrls.length > 0) media[listField.name] = listUrls

  const imageRequired = Boolean(imageField?.required || listField?.required)
  if (imageRequired && sourceImages.length + referenceImages.length === 0) {
    reasons.push('this model needs a source image')
  }

  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, media }
}

/* -------------------------------------------------------------------------- */
/* Body                                                                       */
/* -------------------------------------------------------------------------- */

export type BuiltBody =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; issues: { field: string; message: string }[] }

function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)
  )
}

function matchEnum(allowed: unknown[], value: unknown): unknown {
  const wanted = String(value).toLowerCase()
  return allowed.find(option => String(option).toLowerCase() === wanted)
}

function coerce(
  field: FieldSpec,
  value: unknown,
): { value: unknown } | { message: string } {
  switch (field.type) {
    case 'number':
    case 'integer': {
      const number =
        typeof value === 'string' && value.trim() !== '' ? Number(value) : value
      if (typeof number !== 'number' || !Number.isFinite(number)) {
        return { message: `${field.name} must be a number` }
      }
      if (field.type === 'integer' && !Number.isInteger(number)) {
        return { message: `${field.name} must be a whole number` }
      }
      return { value: number }
    }
    case 'boolean': {
      if (typeof value === 'boolean') return { value }
      if (value === 'true') return { value: true }
      if (value === 'false') return { value: false }
      return { message: `${field.name} must be true or false` }
    }
    case 'string':
      return typeof value === 'string'
        ? { value }
        : { message: `${field.name} must be text` }
    case 'array':
      return Array.isArray(value)
        ? { value }
        : { message: `${field.name} must be a list` }
    default:
      return { value }
  }
}

/** `values` are the non-media fields; `media` comes from placeMedia. */
export function buildBody(
  spec: ModelInputSpec,
  values: Record<string, unknown>,
  media: Record<string, string | string[]>,
): BuiltBody {
  const known = new Map(spec.fields.map(field => [field.name, field]))
  const body: Record<string, unknown> = {}

  // Defaults first: MuAPI's price estimate fails when a field it depends on
  // is missing.
  for (const field of spec.fields) {
    if (
      field.default !== undefined &&
      !field.media &&
      !field.unsupportedMedia
    ) {
      body[field.name] = field.default
    }
  }

  for (const [name, value] of Object.entries(values)) {
    const field = known.get(name)
    // Media only ever comes from `media`, never from loose values.
    if (!field || field.media || field.unsupportedMedia) continue
    if (value === undefined || value === null) continue
    body[name] = value
  }

  for (const [name, value] of Object.entries(media)) {
    if (known.has(name)) body[name] = value
  }

  const issues: { field: string; message: string }[] = []
  const issue = (field: string, message: string) =>
    issues.push({ field, message })

  for (const field of spec.fields) {
    const current = body[field.name]

    if (isEmpty(current)) {
      delete body[field.name]
      if (field.required) issue(field.name, `${field.name} is required`)
      continue
    }

    let value = current
    if (!field.media) {
      const coerced = coerce(field, current)
      if ('message' in coerced) {
        issue(field.name, coerced.message)
        continue
      }
      value = coerced.value
    }

    if (field.enum) {
      const match = matchEnum(field.enum, value)
      if (match === undefined) {
        issue(
          field.name,
          `${field.name} must be one of: ${field.enum.map(String).join(', ')}`,
        )
        continue
      }
      value = match
    }

    if (typeof value === 'number') {
      if (field.min !== undefined && value < field.min) {
        issue(field.name, `${field.name} must be at least ${field.min}`)
        continue
      }
      if (field.max !== undefined && value > field.max) {
        issue(field.name, `${field.name} must be at most ${field.max}`)
        continue
      }
    }

    if (
      Array.isArray(value) &&
      field.maxItems !== undefined &&
      value.length > field.maxItems
    ) {
      issue(
        field.name,
        `${field.name} takes at most ${plural(field.maxItems, 'item')}`,
      )
      continue
    }

    body[field.name] = value
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true, body }
}

/* -------------------------------------------------------------------------- */
/* Alternatives                                                               */
/* -------------------------------------------------------------------------- */

/** Models that can take `need`, nearest first: same family, then same task type, then cheapest. */
export function findAlternatives<T extends MuapiModel>(
  models: T[],
  near: T,
  need: Record<MediaKind, number>,
  limit = 5,
): T[] {
  const kinds: MediaKind[] = ['image', 'video']

  return models
    .filter(
      model =>
        model.name !== near.name &&
        model.enabled &&
        !model.comingSoon &&
        model.category === near.category,
    )
    .filter(model => {
      const capacity = mediaCapacityFromList(model)
      return kinds.every(
        kind =>
          capacity[kind].max >= need[kind] &&
          // A model that insists on a kind we are not supplying is no use.
          !(capacity[kind].required && need[kind] === 0),
      )
    })
    .map(model => ({
      model,
      sameFamily: near.family !== '' && model.family === near.family ? 0 : 1,
    }))
    .sort(
      (a, b) =>
        a.sameFamily - b.sameFamily ||
        a.model.costUsd - b.model.costUsd ||
        a.model.name.localeCompare(b.model.name),
    )
    .slice(0, limit)
    .map(entry => entry.model)
}

/* -------------------------------------------------------------------------- */
/* Prompt text                                                                */
/* -------------------------------------------------------------------------- */

const MAX_DESCRIPTION = 200
const MAX_EXAMPLE = 80

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function show(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** The non-media fields as compact text for a prompt: name, type, allowed values, default, description, one example. */
export function describeFields(spec: ModelInputSpec): string {
  return spec.fields
    .filter(field => !field.media && !field.unsupportedMedia)
    .map(field => {
      const parts = [
        `- ${field.name} (${field.type}${field.required ? ', required' : ''})`,
      ]
      if (field.enum) parts.push(`one of ${field.enum.map(show).join(' | ')}`)
      if (field.min !== undefined || field.max !== undefined) {
        parts.push(`range ${field.min ?? '…'} to ${field.max ?? '…'}`)
      }
      if (field.default !== undefined) {
        parts.push(`default ${show(field.default)}`)
      }
      if (field.description) {
        parts.push(truncate(field.description, MAX_DESCRIPTION))
      }
      if (field.examples && field.examples.length > 0) {
        parts.push(`e.g. ${truncate(show(field.examples[0]), MAX_EXAMPLE)}`)
      }
      return parts.join('; ')
    })
    .join('\n')
}
