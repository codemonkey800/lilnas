import type { MediaKind } from 'src/generation/generation.types'
import type {
  MuapiModel,
  MuapiModelDetail,
} from 'src/generation/muapi/muapi.schemas'
import { FieldRole, readField } from 'src/generation/request/field-roles'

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
  /** A last-frame slot (`last_image`, `end_image_url`). */
  endFrame?: boolean
  /** Takes a file or an earlier job's id (audio, a mask, …) that we never fill. */
  unsupportedMedia?: boolean
}

export interface ModelInputSpec {
  model: string
  endpoint: string
  fields: FieldSpec[]
}

/** An image list holds this many when the schema gives no `maxItems`. */
const DEFAULT_LIST_MAX = 4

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

function mediaOf(
  role: FieldRole | null,
): Pick<FieldSpec, 'media' | 'endFrame' | 'unsupportedMedia'> {
  if (!role) return {}
  if (role.role === 'never') return { unsupportedMedia: true }
  return {
    media: { kind: role.kind, list: role.role === 'list' },
    ...(role.role === 'endFrame' ? { endFrame: true } : {}),
  }
}

function toFieldSpec(
  name: string,
  property: Record<string, unknown>,
  required: boolean,
  category: string,
): FieldSpec {
  const field: FieldSpec = {
    name,
    type: fieldType(property.type),
    required,
    ...mediaOf(readField(name, property, category).role),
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
  const entries = Object.entries(detail.properties)
  // No schema came back: fall back to the list entry's field names.
  if (entries.length === 0) return listInputSpec(detail)

  const required = new Set(
    detail.required.length > 0 ? detail.required : detail.requiredFields,
  )
  return {
    model: detail.name,
    endpoint: detail.endpoint,
    fields: entries.map(([name, property]) =>
      toFieldSpec(name, property, required.has(name), detail.category),
    ),
  }
}

/** What the list entry alone says (input_fields, required_fields): no types, limits or defaults. */
export function listInputSpec(model: MuapiModel): ModelInputSpec {
  const required = new Set(model.requiredFields)
  return {
    model: model.name,
    endpoint: model.endpoint,
    fields: model.inputFields.map(name =>
      toFieldSpec(name, {}, required.has(name), model.category),
    ),
  }
}

/* -------------------------------------------------------------------------- */
/* Placement                                                                  */
/* -------------------------------------------------------------------------- */

export interface SuppliedMedia {
  kind: MediaKind
  use: 'source' | 'reference'
  url: string
}

/** `reasons` read on from the model's name: "takes no source video". */
export type Placement =
  | { ok: true; media: Record<string, string | string[]> }
  | { ok: false; reasons: string[] }

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/**
 * Required fields this bot has no value for: a mask, an earlier job's id, or a
 * list of anything but media, which the fill step cannot write. A model with
 * any can never run.
 */
export const unfillableFields = (spec: ModelInputSpec): string[] =>
  spec.fields
    .filter(
      field =>
        field.required &&
        !field.media &&
        (field.unsupportedMedia || field.type === 'array'),
    )
    .map(field => field.name)

/** The spec's fields of one kind of media, by role. */
function slotsOf(spec: ModelInputSpec, kind: MediaKind) {
  const fields = spec.fields.filter(field => field.media?.kind === kind)
  const list = fields.find(field => field.media?.list)
  return {
    source: fields.find(field => !field.media?.list && !field.endFrame),
    list,
    listMax: list ? (list.maxItems ?? DEFAULT_LIST_MAX) : 0,
    endFrame: fields.find(field => field.endFrame),
  }
}

/**
 * Puts each supplied file in the field meant for it, or says what does not
 * fit. The thing being worked on goes to a source field, else first in a list,
 * and nowhere else. A second source picture may be the last frame; a reference
 * picture never is. When this succeeds every required media field is filled.
 */
export function placeMedia(
  spec: ModelInputSpec,
  supplied: SuppliedMedia[],
): Placement {
  const reasons: string[] = []
  const media: Record<string, string | string[]> = {}

  const unfillable = unfillableFields(spec)
  if (unfillable.length > 0) {
    reasons.push(
      `requires ${unfillable.join(' and ')}, which this bot cannot fill in`,
    )
    return { ok: false, reasons }
  }

  /* Videos ----------------------------------------------------------------- */
  const videos = supplied.filter(item => item.kind === 'video')
  const sourceVideos = videos.filter(item => item.use === 'source')
  const video = slotsOf(spec, 'video')

  if (videos.length > sourceVideos.length) {
    reasons.push('takes no reference videos')
  }
  const [sourceVideo] = sourceVideos
  if (sourceVideos.length > 1) {
    reasons.push('takes only one source video')
  } else if (sourceVideo) {
    if (video.source) media[video.source.name] = sourceVideo.url
    else if (video.list) media[video.list.name] = [sourceVideo.url]
    else reasons.push('takes no source video')
  } else if (video.source?.required || video.list?.required) {
    reasons.push('needs a source video')
  }

  /* Images ----------------------------------------------------------------- */
  const images = supplied.filter(item => item.kind === 'image')
  const sources = images.filter(item => item.use === 'source')
  const references = images.filter(item => item.use === 'reference')
  const image = slotsOf(spec, 'image')
  const listed: string[] = []
  const place = (item: SuppliedMedia, field: FieldSpec | undefined) => {
    if (!field || field.name in media) return false
    media[field.name] = item.url
    return true
  }
  const enlist = (item: SuppliedMedia) => {
    if (listed.length >= image.listMax) return false
    listed.push(item.url)
    return true
  }

  let unplacedSources = 0
  for (const [index, item] of sources.entries()) {
    // The first source is what is worked on, unless that is a video.
    const main = index === 0 && !sourceVideo
    const placed =
      place(item, image.source) ||
      enlist(item) ||
      (!main && place(item, image.endFrame))
    if (!placed) unplacedSources += 1
  }

  let unplacedReferences = 0
  for (const item of references) {
    // With no source picture, a source field that must be filled comes first.
    const placed =
      (image.source?.required && place(item, image.source)) ||
      enlist(item) ||
      (!image.list && place(item, image.source))
    if (!placed) unplacedReferences += 1
  }

  if (image.list && listed.length > 0) media[image.list.name] = listed

  const roomForSources = sources.length - unplacedSources
  if (unplacedSources > 0) {
    reasons.push(
      roomForSources === 0
        ? 'takes no source image'
        : `takes only ${plural(roomForSources, 'source image')}`,
    )
  }
  const roomForReferences = references.length - unplacedReferences
  if (unplacedReferences > 0) {
    reasons.push(
      roomForReferences === 0
        ? sourceVideo && (video.source || video.list)
          ? 'takes a video but no reference images'
          : 'takes no reference images'
        : `takes at most ${plural(roomForReferences, 'reference image')}`,
    )
  }

  const missing = (field: FieldSpec | undefined) =>
    Boolean(field?.required) && !(field!.name in media)
  if (missing(image.source) || missing(image.list)) {
    reasons.push('needs a source image')
  } else if (missing(image.endFrame)) {
    reasons.push('needs a second picture for the last frame')
  }

  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, media }
}

/** Why the files cannot be placed, as one sentence part naming the model. */
export const placementProblem = (model: string, reasons: string[]) =>
  `${model} ${reasons.join(' and ')}`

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
