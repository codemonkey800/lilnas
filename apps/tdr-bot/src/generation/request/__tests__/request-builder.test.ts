import {
  type DetailFixtureName,
  modelDetailResponses,
  modelsResponse,
} from 'src/generation/muapi/__tests__/fixtures'
import {
  type MuapiModel,
  type MuapiModelDetail,
  muapiModelDetailSchema,
  muapiModelListSchema,
} from 'src/generation/muapi/muapi.schemas'
import {
  buildBody,
  describeFields,
  type FieldSpec,
  listInputSpec,
  type ModelInputSpec,
  parseInputSpec,
  placeMedia,
  placementProblem,
  type SuppliedMedia,
} from 'src/generation/request/request-builder'

function detail(name: DetailFixtureName): MuapiModelDetail {
  return muapiModelDetailSchema.parse(modelDetailResponses[name])
}

function specOf(name: DetailFixtureName): ModelInputSpec {
  return parseInputSpec(detail(name))
}

function field(spec: ModelInputSpec, name: string): FieldSpec {
  const found = spec.fields.find(f => f.name === name)
  if (!found) throw new Error(`no field ${name}`)
  return found
}

function handSpec(
  model: string,
  fields: Record<string, Record<string, unknown>>,
  required: string[] = [],
): ModelInputSpec {
  return parseInputSpec({
    name: model,
    description: '',
    category: 'Video to Video',
    family: '',
    costUsd: 0.1,
    dynamicPricing: false,
    endpoint: model,
    inputFields: Object.keys(fields),
    requiredFields: required,
    enabled: true,
    comingSoon: false,
    properties: fields,
    required,
  })
}

const video = (use: 'source' | 'reference' = 'source'): SuppliedMedia => ({
  kind: 'video',
  use,
  url: 'https://cdn.test/v.mp4',
})
const image = (use: 'source' | 'reference', n = 1): SuppliedMedia => ({
  kind: 'image',
  use,
  url: `https://cdn.test/i${n}.png`,
})

const models = muapiModelListSchema.parse(modelsResponse)
function listModel(name: string): MuapiModel {
  const found = models.find(m => m.name === name)
  if (!found) throw new Error(`no model ${name}`)
  return found
}

describe('parseInputSpec', () => {
  it('keeps the model name, endpoint and field order', () => {
    const spec = specOf('flux-schnell')
    expect(spec.model).toBe('flux-schnell')
    expect(spec.endpoint).toBe(detail('flux-schnell').endpoint)
    expect(spec.fields.map(f => f.name)).toEqual([
      'prompt',
      'width',
      'height',
      'num_images',
    ])
  })

  it('reads int, minValue/maxValue, default and required', () => {
    const spec = specOf('flux-schnell')
    expect(field(spec, 'prompt')).toMatchObject({
      type: 'string',
      required: true,
    })
    expect(field(spec, 'prompt').examples).toHaveLength(1)
    expect(field(spec, 'width')).toMatchObject({
      type: 'integer',
      required: false,
      default: 1024,
      min: 128,
      max: 2048,
    })
    expect(field(spec, 'num_images')).toMatchObject({ default: 1, max: 4 })
  })

  it('reads enum, default, boolean and descriptions', () => {
    const spec = specOf('happywan-prime-video-edit')
    expect(field(spec, 'resolution')).toMatchObject({
      type: 'string',
      enum: ['480p', '720p', '1080p'],
      default: '720p',
    })
    expect(field(spec, 'audio')).toMatchObject({
      type: 'boolean',
      default: true,
    })
    expect(field(spec, 'audio').media).toBeUndefined()
    expect(field(spec, 'audio').unsupportedMedia).toBeUndefined()
    expect(field(spec, 'prompt').description).toContain('Video1')
  })

  it('marks the media fields', () => {
    const spec = specOf('happy-horse-1.1-video-edit')
    expect(field(spec, 'video_url').media).toEqual({
      kind: 'video',
      list: false,
    })
    expect(field(spec, 'video_url').required).toBe(true)
    expect(field(spec, 'images_list')).toMatchObject({
      type: 'array',
      maxItems: 5,
      media: { kind: 'image', list: true },
    })
  })

  it('accepts number, float, minimum and maximum', () => {
    const spec = handSpec('hand', {
      a: { type: 'number', minimum: 0.5, maximum: 2 },
      b: { type: 'float' },
      c: { type: 'weird' },
    })
    expect(field(spec, 'a')).toMatchObject({ type: 'number', min: 0.5, max: 2 })
    expect(field(spec, 'b').type).toBe('number')
    expect(field(spec, 'c').type).toBe('unknown')
  })

  it('flags other media-looking fields as unsupported and end frames', () => {
    const spec = handSpec('hand', {
      audio_url: { type: 'string' },
      mask_url: { type: 'string' },
      reference_video_url: { type: 'string' },
      keyframe_urls: { type: 'array' },
      last_image: { type: 'string' },
      end_image_url: { type: 'string' },
    })
    for (const name of [
      'audio_url',
      'mask_url',
      'reference_video_url',
      'keyframe_urls',
    ]) {
      expect(field(spec, name).unsupportedMedia).toBe(true)
      expect(field(spec, name).media).toBeUndefined()
    }
    expect(field(spec, 'last_image')).toMatchObject({
      endFrame: true,
      media: { kind: 'image', list: false },
    })
    expect(field(spec, 'end_image_url').endFrame).toBe(true)
  })
})

describe('listInputSpec', () => {
  const placed = (name: string, supplied: SuppliedMedia[]) =>
    placeMedia(listInputSpec(listModel(name)), supplied)

  it('places media from input_fields and required_fields alone', () => {
    expect(placed('happywan-prime-video-edit', [video()]).ok).toBe(true)
    expect(placed('happywan-prime-video-edit', [])).toEqual({
      ok: false,
      reasons: ['needs a source video'],
    })
    expect(placed('qwen-image-edit', [image('source')])).toEqual({
      ok: true,
      media: { image_url: 'https://cdn.test/i1.png' },
    })
    expect(placed('flux-schnell', []).ok).toBe(true)
  })

  it('takes four images in a list, having no maxItems to go by', () => {
    const pictures = [1, 2, 3, 4, 5].map(n => image('reference', n))
    const model = 'happy-horse-1.1-video-edit'
    expect(placed(model, [video(), ...pictures.slice(0, 4)]).ok).toBe(true)
    expect(placed(model, [video(), ...pictures])).toEqual({
      ok: false,
      reasons: ['takes at most 4 reference images'],
    })
  })

  it('is what a detail without a schema falls back to', () => {
    const model = listModel('happywan-prime-video-edit')
    expect(parseInputSpec({ ...model, properties: {}, required: [] })).toEqual(
      listInputSpec(model),
    )
  })
})

describe('placeMedia', () => {
  const wan = () => specOf('wan2.7-video-edit')

  it('puts the source video in video_url', () => {
    expect(placeMedia(wan(), [video()])).toEqual({
      ok: true,
      media: { video_url: 'https://cdn.test/v.mp4' },
    })
  })

  it('fills images_list with the references in order', () => {
    expect(
      placeMedia(wan(), [
        video(),
        image('reference', 1),
        image('reference', 2),
      ]),
    ).toEqual({
      ok: true,
      media: {
        video_url: 'https://cdn.test/v.mp4',
        images_list: ['https://cdn.test/i1.png', 'https://cdn.test/i2.png'],
      },
    })
  })

  it('puts the source image in the first slot of images_list when there is no image_url', () => {
    const result = placeMedia(wan(), [
      video(),
      image('reference', 2),
      image('source', 1),
    ])
    expect(result).toEqual({
      ok: true,
      media: {
        video_url: 'https://cdn.test/v.mp4',
        images_list: ['https://cdn.test/i1.png', 'https://cdn.test/i2.png'],
      },
    })
  })

  it('puts the source image in image_url and the references in images_list', () => {
    const spec = handSpec(
      'both',
      {
        image_url: { type: 'string' },
        images_list: { type: 'array', maxItems: 3 },
      },
      ['image_url'],
    )
    expect(
      placeMedia(spec, [image('reference', 2), image('source', 1)]),
    ).toEqual({
      ok: true,
      media: {
        image_url: 'https://cdn.test/i1.png',
        images_list: ['https://cdn.test/i2.png'],
      },
    })
  })

  it('lets a lone reference image use a free image_url when there is no images_list', () => {
    const spec = handSpec('single', { image_url: { type: 'string' } }, [
      'image_url',
    ])
    expect(placeMedia(spec, [image('reference')])).toEqual({
      ok: true,
      media: { image_url: 'https://cdn.test/i1.png' },
    })
  })

  it('gives a required image_url the first reference when there is no source', () => {
    const spec = handSpec(
      'both',
      {
        image_url: { type: 'string' },
        images_list: { type: 'array', maxItems: 3 },
      },
      ['image_url'],
    )
    expect(
      placeMedia(spec, [image('reference', 1), image('reference', 2)]),
    ).toEqual({
      ok: true,
      media: {
        image_url: 'https://cdn.test/i1.png',
        images_list: ['https://cdn.test/i2.png'],
      },
    })
  })

  it('fills an end frame only when nothing else fits', () => {
    const spec = handSpec('frames', {
      image_url: { type: 'string' },
      last_image: { type: 'string' },
    })
    expect(placeMedia(spec, [image('source', 1)])).toEqual({
      ok: true,
      media: { image_url: 'https://cdn.test/i1.png' },
    })
    expect(placeMedia(spec, [image('source', 1), image('source', 2)])).toEqual({
      ok: true,
      media: {
        image_url: 'https://cdn.test/i1.png',
        last_image: 'https://cdn.test/i2.png',
      },
    })
  })

  it('never puts a reference picture, or a lone source, in the last frame', () => {
    const spec = handSpec('frames', {
      image_url: { type: 'string' },
      last_image: { type: 'string' },
    })
    expect(
      placeMedia(spec, [image('source', 1), image('reference', 2)]),
    ).toEqual({ ok: false, reasons: ['takes no reference images'] })

    const endOnly = handSpec('end', { last_image: { type: 'string' } })
    expect(placeMedia(endOnly, [image('source', 1)])).toEqual({
      ok: false,
      reasons: ['takes no source image'],
    })
  })

  it('asks for a second picture when the last frame is required', () => {
    const spec = handSpec(
      'transition',
      { image_url: { type: 'string' }, last_image: { type: 'string' } },
      ['image_url', 'last_image'],
    )
    expect(placeMedia(spec, [image('source', 1)])).toEqual({
      ok: false,
      reasons: ['needs a second picture for the last frame'],
    })
  })

  it('lets a picture end a video that is being extended', () => {
    const spec = handSpec(
      'extend',
      { video_url: { type: 'string' }, last_image: { type: 'string' } },
      ['video_url'],
    )
    expect(placeMedia(spec, [video(), image('source')])).toEqual({
      ok: true,
      media: {
        video_url: 'https://cdn.test/v.mp4',
        last_image: 'https://cdn.test/i1.png',
      },
    })
  })

  it.each(['nano-banana-3-edit-cheap', 'qwen2-1-image-to-image'] as const)(
    'puts the picture %s edits in images_list, not in its mask',
    name => {
      const spec = specOf(name)
      expect(field(spec, 'mask_url').unsupportedMedia).toBe(true)

      const placement = placeMedia(spec, [
        image('source', 1),
        image('reference', 2),
      ])
      expect(placement).toEqual({
        ok: true,
        media: {
          images_list: ['https://cdn.test/i1.png', 'https://cdn.test/i2.png'],
        },
      })
      const built = buildBody(
        spec,
        { prompt: 'make it red' },
        placement.ok ? placement.media : {},
      )
      expect(built.ok && built.body).toMatchObject({
        images_list: ['https://cdn.test/i1.png', 'https://cdn.test/i2.png'],
      })
      expect(built.ok && built.body).not.toHaveProperty('mask_url')
    },
  )

  it('puts the source in the product list of kling-4.0-long-image, not in style_image', () => {
    expect(
      placeMedia(specOf('kling-4.0-long-image'), [image('source')]),
    ).toEqual({
      ok: true,
      media: { images_list: ['https://cdn.test/i1.png'] },
    })
  })

  it('puts the video in a list when that is what the editor takes', () => {
    expect(placeMedia(specOf('seedance-2-video-edit'), [video()])).toEqual({
      ok: true,
      media: { videos_list: ['https://cdn.test/v.mp4'] },
    })
  })

  it('does not take a video for an image model’s reference video', () => {
    expect(
      placeMedia(specOf('nano-banana-3-edit-cheap'), [
        video(),
        image('source'),
      ]),
    ).toEqual({ ok: false, reasons: ['takes no source video'] })
  })

  it('fails with a reason when the model takes no reference images', () => {
    expect(
      placeMedia(specOf('happywan-prime-video-edit'), [
        video(),
        image('reference'),
      ]),
    ).toEqual({
      ok: false,
      reasons: ['takes a video but no reference images'],
    })
  })

  it('fails when more references are given than fit', () => {
    const result = placeMedia(wan(), [
      video(),
      ...[1, 2, 3, 4].map(n => image('reference', n)),
    ])
    expect(result).toEqual({
      ok: false,
      reasons: ['takes at most 3 reference images'],
    })
  })

  it('counts a source image against the room for references', () => {
    const spec = handSpec('one', { image_url: { type: 'string' } })
    expect(
      placeMedia(spec, [image('source', 1), image('reference', 2)]),
    ).toEqual({
      ok: false,
      reasons: ['takes no reference images'],
    })
  })

  it('fails when a required video is missing', () => {
    expect(placeMedia(wan(), [image('reference')])).toEqual({
      ok: false,
      reasons: ['needs a source video'],
    })
  })

  it('fails when a required image is missing', () => {
    expect(placeMedia(specOf('flux-2-klein-4b-turbo-edit'), [])).toEqual({
      ok: false,
      reasons: ['needs a source image'],
    })
  })

  it('fails when the model takes no source video or image', () => {
    const result = placeMedia(specOf('flux-schnell'), [
      video(),
      image('source'),
    ])
    expect(result).toEqual({
      ok: false,
      reasons: ['takes no source video', 'takes no source image'],
    })
  })

  it('fails when text-only models are given a reference image or video', () => {
    expect(
      placeMedia(specOf('flux-schnell'), [
        image('reference'),
        video('reference'),
      ]),
    ).toEqual({
      ok: false,
      reasons: ['takes no reference videos', 'takes no reference images'],
    })
  })

  it('fails on a second source video', () => {
    expect(placeMedia(wan(), [video(), video()])).toEqual({
      ok: false,
      reasons: ['takes only one source video'],
    })
  })

  it('succeeds with nothing for a text-only model', () => {
    expect(placeMedia(specOf('flux-schnell'), [])).toEqual({
      ok: true,
      media: {},
    })
  })

  it('names a required field it cannot fill', () => {
    const spec = handSpec(
      'talker',
      { video_url: { type: 'string' }, audio_url: { type: 'string' } },
      ['video_url', 'audio_url'],
    )
    const result = placeMedia(spec, [video()])
    expect(result).toEqual({
      ok: false,
      reasons: ['requires audio_url, which this bot cannot fill in'],
    })
  })

  it('ignores an optional field it cannot fill', () => {
    const spec = handSpec(
      'talker',
      { video_url: { type: 'string' }, audio_url: { type: 'string' } },
      ['video_url'],
    )
    expect(placeMedia(spec, [video()])).toEqual({
      ok: true,
      media: { video_url: 'https://cdn.test/v.mp4' },
    })
  })

  it('reports every problem, one reason each', () => {
    const result = placeMedia(specOf('happywan-prime-video-edit'), [
      video('reference'),
      image('reference'),
    ])
    expect(result).toEqual({
      ok: false,
      reasons: [
        'takes no reference videos',
        'needs a source video',
        'takes no reference images',
      ],
    })
  })
})

describe('buildBody', () => {
  it('starts from the schema defaults', () => {
    const result = buildBody(specOf('flux-schnell'), { prompt: 'a cabin' }, {})
    expect(result).toEqual({
      ok: true,
      body: { prompt: 'a cabin', width: 1024, height: 1024, num_images: 1 },
    })
  })

  it('lays values over defaults and media over both', () => {
    const result = buildBody(
      specOf('wan2.7-video-edit'),
      { prompt: 'make it red', duration: 5, resolution: '1080p' },
      {
        video_url: 'https://cdn.test/v.mp4',
        images_list: ['https://cdn.test/i.png'],
      },
    )
    expect(result).toEqual({
      ok: true,
      body: {
        prompt: 'make it red',
        audio_setting: 'auto',
        resolution: '1080p',
        duration: 5,
        video_url: 'https://cdn.test/v.mp4',
        images_list: ['https://cdn.test/i.png'],
      },
    })
  })

  it('drops keys the schema does not have', () => {
    const result = buildBody(
      specOf('flux-schnell'),
      { prompt: 'x', bogus: 1 },
      { video_url: 'https://cdn.test/v.mp4' },
    )
    expect(result).toEqual({
      ok: true,
      body: { prompt: 'x', width: 1024, height: 1024, num_images: 1 },
    })
  })

  it('ignores media-field values that did not come from placeMedia', () => {
    const result = buildBody(
      specOf('happywan-prime-video-edit'),
      { prompt: 'x', video_url: 'https://evil.test/v.mp4' },
      {},
    )
    expect(result).toEqual({
      ok: false,
      issues: [{ field: 'video_url', message: 'video_url is required' }],
    })
  })

  it('coerces numeric strings and boolean strings', () => {
    const result = buildBody(
      specOf('flux-schnell'),
      { prompt: 'x', width: '512', num_images: ' 2 ' },
      {},
    )
    expect(result.ok && result.body).toMatchObject({
      width: 512,
      num_images: 2,
    })

    const audio = buildBody(
      specOf('happywan-prime-video-edit'),
      { prompt: 'x', audio: 'false' },
      { video_url: 'u' },
    )
    expect(audio.ok && audio.body.audio).toBe(false)
  })

  it('returns the schema spelling for a case-insensitive enum match', () => {
    const result = buildBody(
      specOf('happy-horse-1.1-video-edit'),
      { prompt: 'x', resolution: '1080P' },
      { video_url: 'u' },
    )
    expect(result.ok && result.body.resolution).toBe('1080p')
  })

  it('reports a missing required field', () => {
    expect(buildBody(specOf('flux-schnell'), {}, {})).toEqual({
      ok: false,
      issues: [{ field: 'prompt', message: 'prompt is required' }],
    })
    expect(buildBody(specOf('flux-schnell'), { prompt: '  ' }, {}).ok).toBe(
      false,
    )
  })

  it('reports a value outside the enum', () => {
    expect(
      buildBody(
        specOf('happywan-prime-video-edit'),
        { prompt: 'x', resolution: '4k' },
        { video_url: 'u' },
      ),
    ).toEqual({
      ok: false,
      issues: [
        {
          field: 'resolution',
          message: 'resolution must be one of: 480p, 720p, 1080p',
        },
      ],
    })
  })

  it('reports values outside the range', () => {
    const result = buildBody(
      specOf('flux-schnell'),
      { prompt: 'x', width: 64, height: 4096, num_images: 4 },
      {},
    )
    expect(result).toEqual({
      ok: false,
      issues: [
        { field: 'width', message: 'width must be at least 128' },
        { field: 'height', message: 'height must be at most 2048' },
      ],
    })
  })

  it('reports values that are not numbers or not whole', () => {
    const result = buildBody(
      specOf('flux-schnell'),
      { prompt: 'x', width: 'wide', height: 512.5 },
      {},
    )
    expect(result).toEqual({
      ok: false,
      issues: [
        { field: 'width', message: 'width must be a number' },
        { field: 'height', message: 'height must be a whole number' },
      ],
    })
  })

  it('reports a list longer than maxItems', () => {
    const result = buildBody(
      specOf('flux-2-klein-4b-turbo-edit'),
      { prompt: 'x' },
      { images_list: ['a', 'b', 'c', 'd', 'e'] },
    )
    expect(result).toEqual({
      ok: false,
      issues: [
        { field: 'images_list', message: 'images_list takes at most 4 items' },
      ],
    })
  })

  it('reports a wrong type', () => {
    const result = buildBody(
      specOf('happywan-prime-video-edit'),
      { prompt: 42, audio: 'maybe' },
      { video_url: 'u' },
    )
    expect(result).toEqual({
      ok: false,
      issues: [
        { field: 'prompt', message: 'prompt must be text' },
        { field: 'audio', message: 'audio must be true or false' },
      ],
    })
  })

  it('treats null and undefined values as not given', () => {
    const result = buildBody(
      specOf('flux-schnell'),
      { prompt: 'x', width: null, height: undefined },
      {},
    )
    expect(result.ok && result.body).toMatchObject({
      width: 1024,
      height: 1024,
    })
  })
})

describe('describeFields', () => {
  it('leaves media fields out and describes the rest', () => {
    const text = describeFields(specOf('wan2.7-video-edit'))
    expect(text).not.toContain('video_url')
    expect(text).not.toContain('images_list')
    expect(text).toContain('- prompt (string, required)')
    expect(text).toContain(
      'resolution (string); one of 720p | 1080p; default 720p',
    )
    expect(text).toContain('duration (integer); range 0 to 10; default 0')
    expect(text).toContain('e.g. Change the shirt color to red...')
  })

  it('leaves unsupported media fields out', () => {
    const text = describeFields(
      handSpec('hand', {
        prompt: { type: 'string' },
        audio_url: { type: 'string' },
      }),
    )
    expect(text).toBe('- prompt (string)')
  })

  it('shortens long descriptions', () => {
    const text = describeFields(
      handSpec('hand', {
        prompt: { type: 'string', description: 'word '.repeat(200) },
      }),
    )
    expect(text.length).toBeLessThan(300)
    expect(text).toContain('…')
  })
})

describe('placementProblem', () => {
  it('reads as one sentence part', () => {
    expect(
      placementProblem('flux-schnell', [
        'takes no source video',
        'needs a source image',
      ]),
    ).toBe('flux-schnell takes no source video and needs a source image')
  })
})
