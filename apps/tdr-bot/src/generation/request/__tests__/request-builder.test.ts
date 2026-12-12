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
  findAlternatives,
  mediaCapacity,
  mediaCapacityFromList,
  type ModelInputSpec,
  parseInputSpec,
  placeMedia,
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

  it('classifies media by the schema hint when the name is unfamiliar', () => {
    const spec = handSpec('hand', {
      clip: { type: 'string', field: 'video' },
      pics: { type: 'array', field: 'images_list' },
    })
    expect(field(spec, 'clip').media).toEqual({ kind: 'video', list: false })
    expect(field(spec, 'pics').media).toEqual({ kind: 'image', list: true })
  })

  it('flags other media-looking fields as unsupported and end frames', () => {
    const spec = handSpec('hand', {
      audio_url: { type: 'string' },
      mask_url: { type: 'string' },
      reference_video_url: { type: 'string' },
      videos_list: { type: 'array' },
      last_image: { type: 'string' },
      end_image_url: { type: 'string' },
    })
    for (const name of [
      'audio_url',
      'mask_url',
      'reference_video_url',
      'videos_list',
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

describe('mediaCapacity', () => {
  const none = { max: 0, required: false }

  it('happywan-prime-video-edit takes one video and no images', () => {
    expect(mediaCapacity(specOf('happywan-prime-video-edit'))).toEqual({
      video: { max: 1, required: true },
      image: none,
    })
  })

  it('happy-horse-1.1-video-edit takes one video and five images', () => {
    expect(mediaCapacity(specOf('happy-horse-1.1-video-edit'))).toEqual({
      video: { max: 1, required: true },
      image: { max: 5, required: false },
    })
  })

  it('wan2.7-video-edit takes one video and three images', () => {
    expect(mediaCapacity(specOf('wan2.7-video-edit'))).toEqual({
      video: { max: 1, required: true },
      image: { max: 3, required: false },
    })
  })

  it('flux-2-klein-4b-turbo-edit needs an images_list of up to four', () => {
    expect(mediaCapacity(specOf('flux-2-klein-4b-turbo-edit'))).toEqual({
      video: none,
      image: { max: 4, required: true },
    })
  })

  it('flux-schnell takes nothing', () => {
    expect(mediaCapacity(specOf('flux-schnell'))).toEqual({
      video: none,
      image: none,
    })
  })

  it('defaults images_list to four when maxItems is missing', () => {
    const spec = handSpec('hand', { images_list: { type: 'array' } })
    expect(mediaCapacity(spec).image.max).toBe(4)
  })

  it('counts an end frame as a spare image slot', () => {
    const spec = handSpec(
      'hand',
      { image_url: { type: 'string' }, last_image: { type: 'string' } },
      ['image_url'],
    )
    expect(mediaCapacity(spec).image).toEqual({ max: 2, required: true })
  })

  it('reports nothing when a required media field is unsupported', () => {
    const spec = handSpec(
      'hand',
      { video_url: { type: 'string' }, audio_url: { type: 'string' } },
      ['video_url', 'audio_url'],
    )
    expect(mediaCapacity(spec)).toEqual({ video: none, image: none })
  })

  it('ignores an unsupported media field that is optional', () => {
    const spec = handSpec(
      'hand',
      { video_url: { type: 'string' }, audio_url: { type: 'string' } },
      ['video_url'],
    )
    expect(mediaCapacity(spec).video).toEqual({ max: 1, required: true })
  })
})

describe('mediaCapacityFromList', () => {
  it('answers from input_fields and required_fields alone', () => {
    expect(
      mediaCapacityFromList(listModel('happywan-prime-video-edit')),
    ).toEqual({
      video: { max: 1, required: true },
      image: { max: 0, required: false },
    })
    expect(
      mediaCapacityFromList(listModel('happy-horse-1.1-video-edit')),
    ).toEqual({
      video: { max: 1, required: true },
      image: { max: 4, required: false },
    })
    expect(mediaCapacityFromList(listModel('flux-schnell'))).toEqual({
      video: { max: 0, required: false },
      image: { max: 0, required: false },
    })
    expect(mediaCapacityFromList(listModel('qwen-image-edit')).image).toEqual({
      max: 1,
      required: true,
    })
  })

  it('counts last_image as a slot and ignores other media words', () => {
    const capacity = mediaCapacityFromList(
      listModel('gemini-omni-flash-1-1-image-to-video'),
    )
    expect(capacity.image).toEqual({ max: 2, required: true })
    expect(
      mediaCapacityFromList(listModel('elevenlabs-text-to-dialogue-v3')),
    ).toEqual({
      video: { max: 0, required: false },
      image: { max: 0, required: false },
    })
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
    expect(
      placeMedia(spec, [image('source', 1), image('reference', 2)]),
    ).toEqual({
      ok: true,
      media: {
        image_url: 'https://cdn.test/i1.png',
        last_image: 'https://cdn.test/i2.png',
      },
    })
  })

  it('fails with a reason when the model takes no reference images', () => {
    expect(
      placeMedia(specOf('happywan-prime-video-edit'), [
        video(),
        image('reference'),
      ]),
    ).toEqual({
      ok: false,
      reasons: ['happywan-prime-video-edit takes no reference images'],
    })
  })

  it('fails when more references are given than fit', () => {
    const result = placeMedia(wan(), [
      video(),
      ...[1, 2, 3, 4].map(n => image('reference', n)),
    ])
    expect(result).toEqual({
      ok: false,
      reasons: ['wan2.7-video-edit takes at most 3 reference images'],
    })
  })

  it('counts a source image against the room for references', () => {
    const spec = handSpec('one', { image_url: { type: 'string' } })
    expect(
      placeMedia(spec, [image('source', 1), image('reference', 2)]),
    ).toEqual({
      ok: false,
      reasons: ['one takes no reference images'],
    })
  })

  it('fails when a required video is missing', () => {
    expect(placeMedia(wan(), [image('reference')])).toEqual({
      ok: false,
      reasons: ['this model needs a source video'],
    })
  })

  it('fails when a required image is missing', () => {
    expect(placeMedia(specOf('flux-2-klein-4b-turbo-edit'), [])).toEqual({
      ok: false,
      reasons: ['this model needs a source image'],
    })
  })

  it('fails when the model takes no source video or image', () => {
    const result = placeMedia(specOf('flux-schnell'), [
      video(),
      image('source'),
    ])
    expect(result).toEqual({
      ok: false,
      reasons: [
        'flux-schnell takes no source video',
        'flux-schnell takes no source image',
      ],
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
      reasons: [
        'flux-schnell takes no reference videos',
        'flux-schnell takes no reference images',
      ],
    })
  })

  it('fails on a second source video', () => {
    expect(placeMedia(wan(), [video(), video()])).toEqual({
      ok: false,
      reasons: ['wan2.7-video-edit takes only one source video'],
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
      reasons: ['talker requires audio_url, which this bot cannot fill in'],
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
        'happywan-prime-video-edit takes no reference videos',
        'this model needs a source video',
        'happywan-prime-video-edit takes no reference images',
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

describe('findAlternatives', () => {
  it('finds models for a video plus one reference image near happywan-prime-video-edit', () => {
    const near = listModel('happywan-prime-video-edit')
    const found = findAlternatives(models, near, { video: 1, image: 1 })
    expect(found.map(m => m.name)).toEqual([
      'wan2.7-video-edit',
      'happy-horse-1.1-video-edit',
    ])
  })

  it('puts the same family first, then the cheapest', () => {
    const near = listModel('happy-horse-1.1-video-edit')
    const pool = [
      near,
      { ...listModel('wan2.7-video-edit'), costUsd: 0.01 },
      {
        ...listModel('wan2.7-video-edit'),
        name: 'same-family',
        family: near.family,
        costUsd: 5,
      },
    ]
    expect(
      findAlternatives(pool, near, { video: 1, image: 1 }).map(m => m.name),
    ).toEqual(['same-family', 'wan2.7-video-edit'])
  })

  it('excludes near, disabled, coming-soon and other-category models', () => {
    const near = listModel('happy-horse-1.1-video-edit')
    const wan = listModel('wan2.7-video-edit')
    const pool = [
      near,
      { ...wan, name: 'off', enabled: false },
      { ...wan, name: 'soon', comingSoon: true },
      { ...wan, name: 'other', category: 'Text to Video' },
      wan,
    ]
    expect(
      findAlternatives(pool, near, { video: 1, image: 1 }).map(m => m.name),
    ).toEqual(['wan2.7-video-edit'])
  })

  it('excludes models that need a kind the user is not supplying', () => {
    const near = listModel('happywan-prime-video-edit')
    const found = findAlternatives(models, near, { video: 1, image: 0 })
    expect(found.map(m => m.name)).toEqual(
      expect.arrayContaining(['wan2.7-video-edit']),
    )
    const imageNear = listModel('flux-2-klein-4b-turbo-edit')
    expect(findAlternatives(models, imageNear, { video: 0, image: 0 })).toEqual(
      [],
    )
  })

  it('honours the limit', () => {
    const near = listModel('happywan-prime-video-edit')
    expect(
      findAlternatives(models, near, { video: 1, image: 0 }, 1),
    ).toHaveLength(1)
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
