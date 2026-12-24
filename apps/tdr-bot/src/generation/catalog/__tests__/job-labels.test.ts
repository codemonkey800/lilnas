import { auditModel } from 'src/generation/catalog/audit'
import { jobOf } from 'src/generation/catalog/job-labels'

import { catalogDetails, catalogModels } from './fixtures'

const label = (name: string) =>
  jobOf(catalogDetails.find(model => model.name === name)!)
const model = (name: string) => catalogModels.find(m => m.name === name)!
const detail = (name: string) => catalogDetails.find(m => m.name === name)!

describe('jobOf', () => {
  it('goes by the name where it is plain', () => {
    expect(label('nano-banana-3-edit-cheap')).toBe('image-to-image')
    expect(label('wan2.7-video-edit')).toBe('video-to-video')
    expect(label('veo3.1-fast-image-to-video')).toBe('image-to-video')
    expect(label('seedance-2.5-flash-spicy-first-last-frame')).toBe(
      'start-end-frame',
    )
    expect(label('seedance-2.5-video-extend')).toBe('extend')
    expect(label('topaz-image-upscale')).toBe('upscale')
  })

  it('goes by hand where the name says nothing or misleads', () => {
    expect(label('flux-redux')).toBe('image-to-image')
    expect(label('runway-aleph-v2v')).toBe('video-to-video')
    expect(label('flux-pulid')).toBe('same-subject')
    expect(label('seedance-2-i2v')).toBe('reference-to-video')
    expect(label('midjourney-blend')).toBe('blend')
    expect(label('gpt4o-edit')).toBe('never')
    expect(label('grok-imagine-image-2-edit')).toBe('never')
  })

  it('says nothing about a model it has not been told of', () => {
    expect(
      jobOf({ name: 'brand-new-thing', category: 'Image to Image' }),
    ).toBeNull()
  })
})

describe('taskType', () => {
  it('follows the label where MuAPI files a model under the wrong category', () => {
    expect(model('qwen-text-to-image-2512').taskType).toBe('text-to-image')
    expect(model('leonardoai-motion-2.0').taskType).toBe('text-to-video')
    expect(model('seedance-2-mini-omni-reference').taskType).toBe(
      'image-to-video',
    )
    expect(model('topaz-video-upscale').taskType).toBe('video-to-video')
  })
})

describe('auditModel', () => {
  it('has nothing to say about the recorded catalog', () => {
    expect(
      catalogDetails.flatMap(each =>
        auditModel(each).map(problem => `${each.name}: ${problem}`),
      ),
    ).toEqual([])
  })

  it('reports unlabelled models, unknown fields and labels that cannot hold', () => {
    const edit = detail('nano-banana-edit')

    expect(auditModel({ ...edit, name: 'brand-new-thing' })).toEqual([
      'no job label (Image to Image)',
    ])
    expect(
      auditModel({
        ...edit,
        properties: {
          ...edit.properties,
          pose_image_url: { type: 'string', field: 'image' },
        },
      }),
    ).toEqual(['field pose_image_url: unknown media field'])
    expect(
      auditModel({
        ...edit,
        properties: { ...edit.properties, mask_url: { type: 'array' } },
      })[0],
    ).toMatch(/^field mask_url: unexpected shape/)
    expect(
      auditModel({
        ...edit,
        properties: {
          ...edit.properties,
          request_id: { type: 'string' },
        },
        required: ['request_id'],
      })[0],
    ).toMatch(/needs request_id: label it never/)
    expect(auditModel({ ...detail('flux-dev'), name: 'flux-redux' })).toEqual([
      expect.stringContaining('labelled image-to-image, but it takes no'),
    ])
  })

  it('ignores models the bot never sees', () => {
    const unknown = { ...detail('flux-dev'), name: 'brand-new-thing' }
    expect(auditModel({ ...unknown, enabled: false })).toEqual([])
    expect(auditModel({ ...unknown, category: 'Text to Audio' })).toEqual([])
  })
})
