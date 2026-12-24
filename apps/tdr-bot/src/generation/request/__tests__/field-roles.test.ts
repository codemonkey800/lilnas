import {
  type DetailFixtureName,
  modelDetailResponses,
} from 'src/generation/muapi/__tests__/fixtures'
import { muapiModelDetailSchema } from 'src/generation/muapi/muapi.schemas'
import { fieldSurprises, readField } from 'src/generation/request/field-roles'

const EDIT = 'Image to Image'

describe('readField', () => {
  it('gives the files a person supplies their place', () => {
    const image = { type: 'string', field: 'image' }
    const role = (name: string, property: Record<string, unknown>) =>
      readField(name, property, EDIT)

    expect(role('image_url', image)).toEqual({
      role: { role: 'source', kind: 'image' },
    })
    expect(role('last_image_url', image)).toEqual({
      role: { role: 'endFrame', kind: 'image' },
    })
    expect(
      role('images_list', { type: 'array', field: 'images_list', maxItems: 4 }),
    ).toEqual({ role: { role: 'list', kind: 'image' } })
    expect(role('mask_url', image)).toEqual({ role: { role: 'never' } })
  })

  it('works on a video only in a Video to Video model', () => {
    const video = { type: 'string', field: 'video' }
    expect(readField('video_url', video, 'Video to Video').role).toEqual({
      role: 'source',
      kind: 'video',
    })
    for (const category of ['Text to Image', EDIT, 'Image to Video']) {
      expect(readField('video_url', video, category)).toEqual({
        role: { role: 'never' },
      })
    }
  })

  it('leaves ordinary settings alone', () => {
    for (const [name, property] of Object.entries({
      prompt: { type: 'string' },
      audio: { type: 'boolean' },
      num_images: { type: 'int' },
      preserve_audio: { type: 'boolean' },
    })) {
      expect(readField(name, property, EDIT)).toEqual({ role: null })
    }
  })

  it('never fills a media field it does not know, and says so', () => {
    expect(
      readField('backdrop_url', { type: 'string', field: 'image' }, EDIT),
    ).toEqual({
      role: { role: 'never' },
      surprise: { field: 'backdrop_url', problem: 'unknown media field' },
    })
    expect(readField('backdrop_url', {}, EDIT).role).toEqual({ role: 'never' })
  })

  it('never fills a known field whose shape has changed', () => {
    const { role, surprise } = readField(
      'image_url',
      { type: 'array', field: 'images_list' },
      EDIT,
    )
    expect(role).toEqual({ role: 'never' })
    expect(surprise?.problem).toMatch(/^unexpected shape \(type: /)
  })
})

describe('fieldSurprises', () => {
  it.each(Object.keys(modelDetailResponses) as DetailFixtureName[])(
    'finds none in %s',
    name => {
      const detail = muapiModelDetailSchema.parse(modelDetailResponses[name])
      expect(fieldSurprises(detail.properties, detail.category)).toEqual([])
    },
  )
})
