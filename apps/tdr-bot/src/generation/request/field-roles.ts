import { z } from 'zod'

import { MediaKind, MUAPI_CATEGORY } from 'src/generation/generation.types'

/**
 * What each MuAPI input field that carries a file (or points at an earlier
 * job) is for. MuAPI tags a field only by the kind of file it takes, so a mask
 * and the picture being edited both say `image`; the name is the only thing
 * that tells them apart. This table is written by hand from the live schemas
 * and is the one place that decides where the user's files may go.
 *
 * - `source`: the thing being edited or animated.
 * - `list`: a list of pictures (or videos), the source first when there is no
 *   `source` field, then the references.
 * - `endFrame`: the picture a video ends on.
 * - `never`: not filled by this bot. A model that requires one is not offered.
 */
export type FieldRole =
  { role: 'source' | 'list' | 'endFrame'; kind: MediaKind } | { role: 'never' }

type Shape =
  | 'imageUrl'
  | 'videoUrl'
  | 'audioUrl'
  | 'text'
  | 'images'
  | 'videos'
  | 'audios'
  | 'strings'
  | 'objects'
  | 'numbers'

interface Row {
  role: FieldRole
  /** The role in these categories instead of `role`. */
  in?: Partial<Record<string, FieldRole>>
  shape: Shape
}

const url = (hint: z.ZodType) =>
  z.object({ type: z.literal('string').optional(), field: hint.optional() })

const list = (item: string, hint: z.ZodType) =>
  z.object({
    type: z.literal('array').optional(),
    field: hint.optional(),
    items: z.object({ type: z.literal(item).optional() }).optional(),
    maxItems: z.number().int().positive().optional(),
  })

/** What a field's schema must look like for its role to be trusted. */
const SHAPES: Record<Shape, z.ZodType> = {
  imageUrl: url(z.literal('image')),
  videoUrl: url(z.literal('video')),
  audioUrl: url(z.literal('audio')),
  text: url(z.undefined()),
  images: list('string', z.literal('images_list')),
  videos: list('string', z.literal('videos_list')),
  audios: list('string', z.literal('audios_list')),
  strings: list('string', z.undefined()),
  objects: list('object', z.undefined()),
  numbers: list('integer', z.undefined()),
}

const NEVER: FieldRole = { role: 'never' }
const IMAGE_SOURCE: FieldRole = { role: 'source', kind: 'image' }
const IMAGE_LIST: FieldRole = { role: 'list', kind: 'image' }
const END_FRAME: FieldRole = { role: 'endFrame', kind: 'image' }

const VIDEO_TO_VIDEO = MUAPI_CATEGORY['video-to-video']

const never = (shape: Shape): Row => ({ role: NEVER, shape })

const FIELD_ROLES: ReadonlyMap<string, Row> = new Map(
  Object.entries<Row>({
    image_url: { role: IMAGE_SOURCE, shape: 'imageUrl' },
    start_image_url: { role: IMAGE_SOURCE, shape: 'imageUrl' },
    images_list: { role: IMAGE_LIST, shape: 'images' },
    reference_images: { role: IMAGE_LIST, shape: 'images' },
    last_image: { role: END_FRAME, shape: 'imageUrl' },
    last_image_url: { role: END_FRAME, shape: 'imageUrl' },
    end_image_url: { role: END_FRAME, shape: 'imageUrl' },

    // Only a Video to Video model works on the video it is given; everywhere
    // else it is a reference to copy motion or style from.
    video_url: {
      role: NEVER,
      in: { [VIDEO_TO_VIDEO]: { role: 'source', kind: 'video' } },
      shape: 'videoUrl',
    },
    videos_list: {
      role: NEVER,
      in: { [VIDEO_TO_VIDEO]: { role: 'list', kind: 'video' } },
      shape: 'videos',
    },

    // Pictures with a job of their own.
    mask_url: never('imageUrl'),
    mask_image_url: never('imageUrl'),
    marked_image_url: never('imageUrl'),
    watermark_image_url: never('imageUrl'),
    swap_url: never('imageUrl'),
    model_image_url: never('imageUrl'),
    garment_image_url: never('imageUrl'),
    person_image_url: never('imageUrl'),
    product_image_url: never('imageUrl'),
    style_image: never('imageUrl'),
    subject_image: never('imageUrl'),
    keyframe_urls: never('images'),
    dref: never('images'),
    sref: never('strings'),
    elements: never('objects'),
    mask_indexs: never('numbers'),

    // Reference videos and audio.
    reference_video_url: never('videoUrl'),
    reference_videos: never('videos'),
    video_files: never('videos'),
    audio_url: never('audioUrl'),
    audio_files: never('audios'),
    audios_list: never('audios'),
    reference_audios: never('audios'),
    subtitle_url: never('text'),

    // Ids of earlier MuAPI jobs, voices and characters.
    request_id: never('text'),
    draft_request_id: never('text'),
    audio_ids: never('strings'),
    character_ids: never('strings'),
  }),
)

// For a field that is not in the table. Bare words such as `audio` are left
// out: happywan's `audio` is a boolean.
const MEDIA_NAME =
  /^(?!num_|max_).*(_url|_urls|_image|_images|_video|_videos|_list|_files|request_id)$|^(images|videos|audios|masks|files)$/
const MEDIA_HINT = /image|video|audio|mask|media|file/

/** A media field the table does not cover, or whose schema changed shape. */
export interface FieldSurprise {
  field: string
  problem: string
}

export type FieldReading = {
  role: FieldRole | null
  surprise?: FieldSurprise
}

/**
 * The role of a model's field; null when it is an ordinary setting. A field
 * that looks like media but is unknown, or is not shaped as expected, is
 * `never`: guessing is how a photo ends up in a mask.
 */
export function readField(
  name: string,
  property: Record<string, unknown>,
  category: string,
): FieldReading {
  const row = FIELD_ROLES.get(name)

  if (!row) {
    // A switch or a number is a setting, whatever it is called.
    const { type, field: hint } = property
    const carriesFile =
      type === undefined || type === 'string' || type === 'array'
    const looksLikeMedia =
      typeof hint === 'string' ? MEDIA_HINT.test(hint) : MEDIA_NAME.test(name)
    if (!carriesFile || !looksLikeMedia) return { role: null }

    return {
      role: NEVER,
      surprise: { field: name, problem: 'unknown media field' },
    }
  }

  const checked = SHAPES[row.shape].safeParse(property)
  if (!checked.success) {
    const problem = checked.error.issues
      .map(issue => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')
    return {
      role: NEVER,
      surprise: { field: name, problem: `unexpected shape (${problem})` },
    }
  }

  return { role: row.in?.[category] ?? row.role }
}

/** The media fields of a model's schema that the table cannot account for. */
export function fieldSurprises(
  properties: Record<string, Record<string, unknown>>,
  category: string,
): FieldSurprise[] {
  return Object.entries(properties).flatMap(
    ([name, property]) => readField(name, property, category).surprise ?? [],
  )
}
