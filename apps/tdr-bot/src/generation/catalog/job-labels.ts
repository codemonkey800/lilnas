import { MUAPI_CATEGORY, TaskType } from 'src/generation/generation.types'

/**
 * What each model is for. MuAPI's own categories go by what a model takes and
 * makes, so an upscaler, a face changer and an ordinary editor are all "Image
 * to Image". Here a model is one of the five general jobs (the task types), a
 * special job that is offered only when asked for, or `never`.
 *
 * Names settle the obvious ones; the rest are listed by hand after reading
 * their descriptions. `pnpm audit:models` fails when MuAPI adds a model
 * that neither covers; until it is labelled, it is used only when a request
 * gives its exact name.
 */

/** Jobs offered only when the user asks for them, and how the planner is told. */
export const SPECIAL_JOB_INFO = {
  upscale: 'raise the resolution of a picture or video',
  'remove-background': 'cut the background out',
  'remove-watermark': 'take a watermark, logo or captions off a video',
  extend: 'continue a video, or widen a picture past its edges',
  reframe: 'change the shape (aspect ratio) of a picture or video, or crop it',
  'motion-control':
    'make the person in a picture move like the person in a video, or recast a video',
  'face-swap': 'put the face in a picture on someone in a video',
  layers: 'split a picture into layers, or cut objects out of it',
  effects: 'apply a ready-made effect, filter or style preset',
  retouch: 'smooth skin, or add colour to a black and white photo',
  'same-subject':
    'a new picture of the same person or character, not an edit of the photo',
  blend: 'blend several pictures into a new one with no instructions',
  'product-shot': 'put a product photo in a new scene',
  'long-image': 'one long product page or web page design',
  'image-set': 'a set of matching pictures, such as a carousel',
  'reference-to-video':
    'a new video with the people or things in reference pictures',
  'start-end-frame': 'a video that starts on one picture and ends on another',
  'motion-graphics': 'animated graphics, titles or charts',
  captions: 'put captions on a video',
  clips: 'cut a long video into short clips',
  translate: 'dub a video into another language',
  'add-sound': 'make a soundtrack for a video',
  'depth-map': 'a depth map of a video',
} as const satisfies Record<string, string>

export type SpecialJob = keyof typeof SPECIAL_JOB_INFO

export const SPECIAL_JOBS = Object.keys(SPECIAL_JOB_INFO) as [
  SpecialJob,
  ...SpecialJob[],
]

/**
 * `never`: it needs something the bot cannot supply, or what it makes is not a
 * picture or video.
 */
export type ModelJob = TaskType | SpecialJob | 'never'

export const isSpecialJob = (job: ModelJob | null): job is SpecialJob =>
  job !== null && Object.hasOwn(SPECIAL_JOB_INFO, job)

const TEXT_TO_IMAGE = MUAPI_CATEGORY['text-to-image']
const IMAGE_TO_IMAGE = MUAPI_CATEGORY['image-to-image']
const TEXT_TO_VIDEO = MUAPI_CATEGORY['text-to-video']
const IMAGE_TO_VIDEO = MUAPI_CATEGORY['image-to-video']
const VIDEO_TO_VIDEO = MUAPI_CATEGORY['video-to-video']

/** Per category, first match wins. A hand label always comes before these. */
const NAME_RULES: Record<string, [RegExp, ModelJob][]> = {
  [TEXT_TO_IMAGE]: [[/-(text-to-image|t2i)(-|$)/, 'text-to-image']],
  [IMAGE_TO_IMAGE]: [
    [/-upscale(-|$)/, 'upscale'],
    [/-(layer|layerize|layer-decomposition)$/, 'layers'],
    [/-(edit|image-to-image|i2i)(-|$)/, 'image-to-image'],
  ],
  [TEXT_TO_VIDEO]: [
    [/-omni-reference(-|$)/, 'reference-to-video'],
    [/-(text-to-video|t2v)(-|$)/, 'text-to-video'],
  ],
  [IMAGE_TO_VIDEO]: [
    [
      /-(omni-reference|reference|reference-(to-)?video)(-|$)/,
      'reference-to-video',
    ],
    [/-(first-last-frames?|start-end(-to)?-video)(-|$)/, 'start-end-frame'],
    [/-(image-to-video|i2v|keyframe-to-video)(-|$)/, 'image-to-video'],
  ],
  [VIDEO_TO_VIDEO]: [
    [/-extend(-|$)/, 'extend'],
    [/-motion-control$/, 'motion-control'],
    [/(^|-)upscaler?(-|$)/, 'upscale'],
    [/-(video-edit|edit)(-|$)/, 'video-to-video'],
  ],
}

/** Models by hand, for names that say nothing or say the wrong thing. */
const HAND_LABELS: Partial<Record<ModelJob, readonly string[]>> = {
  'text-to-image': [
    'ai-anime-generator',
    'bytedance-seedream-5.0-pro',
    'bytedance-seedream-v3',
    'bytedance-seedream-v4',
    'bytedance-seedream-v4.5',
    'bytedance-seedream-v5.0',
    'chroma-image',
    'flux-2-dev',
    'flux-2-flex',
    'flux-2-klein-4b',
    'flux-2-klein-4b-turbo',
    'flux-2-klein-9b',
    'flux-2-klein-9b-turbo',
    'flux-2-pro',
    'flux-dev',
    'flux-krea-dev',
    'flux-schnell',
    'google-imagen4',
    'google-imagen4-fast',
    'google-imagen4-ultra',
    'gpt-image-1.5',
    'grok-imagine-image-2',
    'hidream-i1-dev',
    'hidream-i1-fast',
    'hidream-i1-full',
    'hunyuan-image-2.1',
    'hunyuan-image-3.0',
    'ideogram-v4',
    'kling-o3-image',
    'krea-v2-turbo',
    'leonardoai-lucid-origin',
    'leonardoai-phoenix-1.0',
    'midjourney-imagine',
    'midjourney-niji',
    'midjourney-v7',
    'midjourney-v8',
    'midjourney-v8-niji',
    'nano-banana',
    'nano-banana-2',
    'nano-banana-2-1',
    'nano-banana-2-lite',
    'nano-banana-3',
    'nano-banana-3-cheap',
    'nano-banana-pro',
    'neta-lumina',
    'perfect-pony-xl',
    'qwen-image',
    'qwen-image-2.0',
    'qwen-image-2.0-pro',
    // filed under Image to Image, but takes no picture
    'qwen-text-to-image-2512',
    'sdxl-image',
    'seedream-5.0-flash',
    'seedream-5.5',
    'z-image-base',
    'z-image-p',
    'z-image-turbo',
  ],
  'image-to-image': [
    'bytedance-seededit-v3',
    'flux-3-klein-edit-image',
    'flux-redux',
    'kling-o1-edit-image',
  ],
  'text-to-video': [
    // filed under Image to Video; "from text prompts", the picture is optional
    'leonardoai-motion-2.0',
    'openai-sora',
  ],
  'image-to-video': ['midjourney-video', 'minimax-hailuo-2.3-fast'],
  'video-to-video': ['runway-aleph-v2v', 'wan2.2-edit-video'],

  upscale: ['ai-image-upscaler'],
  'remove-background': ['ai-background-remover', 'video-background-remover'],
  'remove-watermark': [
    'seedance-2-video-watermark-remover-pro',
    'seedance-2-watermark-remover',
    'video-watermark-remover',
  ],
  extend: ['ai-image-extension'],
  reframe: [
    'autocrop',
    'ideogram-v3-reframe',
    'luma-flash-reframe',
    // "transform and resize"
    'remix-video',
  ],
  'motion-control': ['ai-dance-effects', 'wan2.2-animate'],
  'face-swap': ['ai-video-face-swap'],
  layers: ['nano-banana-3-segment'],
  effects: [
    'ai-ghibli-style',
    'ai-video-effects',
    // preset expressions and camera angles, no prompt
    'face-expression-change',
    'flux-kontext-effects',
    'image-effects',
    'motion-controls',
    'nano-banana-effects',
    'photo-pack',
    'portrait-stylist',
    'vfx',
    'video-effects',
  ],
  retouch: ['ai-color-photo', 'ai-skin-enhancer'],
  'same-subject': [
    'flux-pulid',
    'ideogram-character',
    'minimax-image-01-subject-reference',
    'vidu-q2-reference-to-image',
  ],
  blend: ['midjourney-blend'],
  'product-shot': ['ai-product-shot'],
  'long-image': ['kling-4.0-long-image'],
  'image-set': ['kling-4.0-image-set', 'tiktok-carousel'],
  'reference-to-video': [
    'grok-imagine-video-1-5-preview',
    // named image-to-video, but the pictures are references, not a first frame
    'kling-v3.0-omni-4k-image-to-video',
    'kling-v3.0-omni-pro-image-to-video',
    'kling-v3.0-omni-standard-image-to-video',
    'seedance-2-i2v',
    'seedance-2-i2v-480p',
    'seedance-lite-reference-video',
    'wan2.1-reference-video',
  ],
  'start-end-frame': ['pixverse-v6-transition'],
  'motion-graphics': ['motion-graphics'],
  captions: ['ai-captions'],
  clips: ['ai-clipping'],
  translate: ['heygen-video-translate', 'seed-audio-1.5-video-translation'],
  'add-sound': ['mmaudio-v2-video-to-video'],
  'depth-map': ['depth-anything'],

  never: [
    // needs a mask, or a second picture with a job of its own
    'add-image-watermark',
    'add-video-watermark',
    'ai-dress-change',
    'ai-image-face-swap',
    'ai-object-eraser',
    'ai-product-photography',
    'gpt4o-edit',
    // continues or changes an earlier MuAPI job
    'gemini-omni-flash-1-2-extend',
    'grok-imagine-extend',
    'grok-imagine-image-2-edit',
    'kling-4.5-draft-to-video',
    'midjourney-inpaint',
    'midjourney-pan',
    'midjourney-remix',
    'midjourney-reroll',
    'midjourney-upscale',
    'midjourney-variation',
    'midjourney-zoom',
    'motion-graphics-edit',
    'seedance-2-extend',
    'seedance-2-vip-extend',
    'seedance-2-vip-extend-1080p',
    'veo3.1-4k-video',
    'veo3.1-extend-video',
    // needs audio or a second video
    'infinitetalk-video-to-video',
    'runway-act-two-i2v',
    'runway-act-two-v2v',
    'video-combiner',
    'volcengine-video-to-video-lip-sync',
    // needs a list of scenes
    'openai-sora-2-pro-storyboard',
    // makes a character id, not a picture
    'gemini-omni-character',
    'seedance-2-character',
  ],
}

const LABEL_BY_NAME = new Map(
  Object.entries(HAND_LABELS).flatMap(([job, names]) =>
    names.map(name => [name, job as ModelJob] as const),
  ),
)

/** What a model is for; null when nobody has said yet. */
export function jobOf(model: {
  name: string
  category: string
}): ModelJob | null {
  const byHand = LABEL_BY_NAME.get(model.name)
  if (byHand) return byHand

  const rule = NAME_RULES[model.category]?.find(([pattern]) =>
    pattern.test(model.name),
  )
  return rule?.[1] ?? null
}
