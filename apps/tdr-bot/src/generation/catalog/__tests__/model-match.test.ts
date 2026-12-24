import { SpecialJob } from 'src/generation/catalog/job-labels'
import {
  alternativesTo,
  familyOf,
  fittingModels,
  ModelRequest,
  modelsToList,
  namesModel,
  resolveModel,
  wordsOf,
} from 'src/generation/catalog/model-match'
import type { CatalogModel } from 'src/generation/catalog/muapi-catalog.service'
import { TASK_TYPES, TaskType } from 'src/generation/generation.types'
import type { SuppliedMedia } from 'src/generation/request/request-builder'

import { catalogModels as models } from './fixtures'

const image = (n = 1, use: SuppliedMedia['use'] = 'source'): SuppliedMedia => ({
  kind: 'image',
  use,
  url: `A${n}`,
})
const video: SuppliedMedia = { kind: 'video', use: 'source', url: 'V1' }

const GENERATE: ModelRequest = { taskType: 'text-to-image' }
const EDIT: ModelRequest = { taskType: 'image-to-image', supplied: [image()] }
const VIDEO: ModelRequest = { taskType: 'text-to-video' }
const ANIMATE: ModelRequest = {
  taskType: 'image-to-video',
  supplied: [image()],
}
const FRAMES: ModelRequest = {
  taskType: 'image-to-video',
  supplied: [image(1), image(2)],
}
const REFERENCE: ModelRequest = {
  taskType: 'image-to-video',
  supplied: [image(1, 'reference')],
}
const EDIT_VIDEO: ModelRequest = {
  taskType: 'video-to-video',
  supplied: [video],
}
const special = (
  specialJob: SpecialJob,
  request: ModelRequest,
): ModelRequest => ({ ...request, specialJob })

const names = (list: CatalogModel[]) => list.map(model => model.name)

/** The names a query comes to: one when it is used, more when it is asked. */
function meant(query: string, request: ModelRequest): string[] {
  const found = resolveModel(models, query, request)
  if (found.kind === 'exact') return [found.model.name]
  if (found.kind === 'ambiguous') return names(found.candidates).sort()
  return []
}
function none(query: string, request: ModelRequest) {
  const found = resolveModel(models, query, request)
  if (found.kind !== 'none') throw new Error(`${query} is ${found.kind}`)
  return found
}

const NANO_EDITORS = [
  'nano-banana-2-1-edit',
  'nano-banana-2-edit',
  'nano-banana-2-lite-edit',
  'nano-banana-3-edit',
  'nano-banana-3-edit-cheap',
  'nano-banana-edit',
  'nano-banana-pro-edit',
]
const NANO_GENERATORS = [
  'nano-banana',
  'nano-banana-2',
  'nano-banana-2-1',
  'nano-banana-2-lite',
  'nano-banana-3',
  'nano-banana-3-cheap',
  'nano-banana-pro',
]

describe('wordsOf', () => {
  it.each([
    ['wan2.7-image-edit', ['wan', '2.7', 'image', 'edit']],
    ['kling-v2.1-pro-i2v', ['kling', '2.1', 'pro', 'i2v']],
    ['kling 4.0 image to video', ['kling', '4', 'i2v']],
    ['nano-banana-2-1-edit', ['nano', 'banana', '2', '2.1', 'edit']],
    ['minimax-hailuo-02-pro-t2v', ['minimax', 'hailuo', '2', 'pro', 't2v']],
    ['vidu-q2-reference', ['vidu', 'q2', 'reference']],
    [
      'seedance-2.5-intl-video-edit-480p',
      ['seedance', '2.5', 'intl', 'video', 'edit', '480p'],
    ],
    ['kling-o1-edit-image', ['kling', 'o1', 'edit', 'image']],
  ])('reads %s', (text, words) => {
    expect(wordsOf(text)).toEqual(words)
  })
})

describe('familyOf', () => {
  it.each([
    ['nano-banana-3-edit-cheap', 'nano banana'],
    ['bytedance-seedream-v4-edit', 'seedream'],
    ['wan2.7-video-edit', 'wan'],
    ['happywan-prime-video-edit', 'happywan'],
    ['happy-horse-1.1-video-edit', 'happy horse'],
    ['openai-sora-2-text-to-video', 'sora'],
  ])('%s is %s', (name, family) => {
    expect(familyOf(name)).toBe(family)
  })
})

describe('resolveModel', () => {
  describe('nano banana', () => {
    it('is the editors for an edit and the generators for a new image', () => {
      expect(meant('nano banana', EDIT)).toEqual(NANO_EDITORS)
      expect(meant('nanobanana', EDIT)).toEqual(NANO_EDITORS)
      expect(meant('nano banana', GENERATE)).toEqual(NANO_GENERATORS)
    })

    it('is used directly when the words leave one', () => {
      expect(meant('nano banana 3 cheap', EDIT)).toEqual([
        'nano-banana-3-edit-cheap',
      ])
      expect(meant('Nano Banana Pro', EDIT)).toEqual(['nano-banana-pro-edit'])
    })

    it('asks between the versions of 2', () => {
      expect(meant('nano banana 2', EDIT)).toEqual([
        'nano-banana-2-1-edit',
        'nano-banana-2-edit',
        'nano-banana-2-lite-edit',
      ])
    })

    it('is that one model when typed as its catalog name', () => {
      expect(meant('nano-banana', GENERATE)).toEqual(['nano-banana'])

      const { known, misfit, candidates } = none('nano-banana', EDIT)
      expect(known).toBe(true)
      expect(misfit).toMatchObject({
        model: { name: 'nano-banana' },
        why: 'takes no source image',
      })
      expect(names(candidates).sort()).toEqual(NANO_EDITORS)
    })

    it('offers the family for a version there is not', () => {
      const { known, candidates } = none('nano banana 9', EDIT)
      expect(known).toBe(false)
      expect(names(candidates).sort()).toEqual(NANO_EDITORS)
    })
  })

  it('leaves variants out unless they are named', () => {
    const plain = meant('seedance', ANIMATE)
    expect(plain).toHaveLength(12)
    expect(plain.join()).not.toMatch(/spicy|intl|vip|\d{3,4}p|4k/)

    const spicy = meant('seedance spicy', ANIMATE)
    expect(spicy.length).toBeGreaterThan(1)
    expect(spicy.every(name => name.includes('spicy'))).toBe(true)
  })

  it('goes by the pictures: one, a first and last, or a reference', () => {
    expect(meant('seedance 2.5', ANIMATE)).toEqual([
      'seedance-2.5-flash-image-to-video',
      'seedance-2.5-image-to-video',
    ])
    expect(meant('seedance 2.5', FRAMES)).toEqual([
      'seedance-2.5-first-last-frame',
      'seedance-2.5-flash-first-last-frame',
    ])
    expect(meant('seedance 2.5', REFERENCE)).toEqual([
      'seedance-2.5-flash-reference-to-video',
      'seedance-2.5-omni-reference',
    ])
  })

  it('never swaps a version for another that looks like it', () => {
    // Kling 3 makes only video; Kling O3 is another model.
    const { known, candidates } = none('kling 3', EDIT)
    expect(known).toBe(true)
    expect(names(candidates)).toContain('kling-o3-image-edit')
    expect(meant('veo 3', VIDEO)).toEqual([
      'veo3-fast-text-to-video',
      'veo3-text-to-video',
    ])
  })

  it('reads a bare version loosely when nothing has exactly that', () => {
    expect(meant('wan 2', EDIT_VIDEO)).toEqual([
      'wan2.2-edit-video',
      'wan2.7-video-edit',
    ])
  })

  it('takes words that only say the job in its stride', () => {
    expect(meant('seedance video', ANIMATE)).toEqual(meant('seedance', ANIMATE))
    expect(meant('nano banana edit', EDIT)).toEqual(NANO_EDITORS)
  })

  it('says who can when the family cannot', () => {
    const { known, candidates, others } = none('veo', EDIT)
    expect(known).toBe(true)
    expect(candidates).toEqual([])
    expect(names(others)).toEqual(names(fittingModels(models, EDIT)))
    expect(none('dall-e 3', GENERATE).known).toBe(false)
  })

  it('uses a special model named in full, or by a name with no other job', () => {
    expect(meant('flux-pulid', EDIT)).toEqual(['flux-pulid'])
    expect(meant('topaz', EDIT)).toEqual([
      'topaz-image-upscale',
      'topaz-upscale-image-creative',
      'topaz-upscale-image-generative',
      'topaz-upscale-image-precision',
    ])
  })

  it('finds the special model of a family, else a plain editor to tell', () => {
    expect(meant('nano banana', special('upscale', EDIT))).toEqual([
      'nano-banana-3-upscale',
    ])
    expect(meant('nano banana', special('remove-background', EDIT))).toEqual(
      NANO_EDITORS,
    )
    expect(none('flux redux', special('upscale', EDIT)).candidates).toEqual([])
  })

  it('never uses a model that needs what the bot has not got', () => {
    const { misfit } = none('gpt4o-edit', EDIT)
    expect(misfit?.why).toMatch(/mask_image_url/)
    expect(none('seedance-2-character', ANIMATE).misfit?.why).toMatch(
      /can't give it|makes/,
    )
  })

  it('leaves an unlabelled model to its full name', () => {
    const fresh = {
      ...models.find(model => model.name === 'nano-banana-edit')!,
      name: 'nano-banana-x',
      job: null,
    }
    const all = [...models, fresh]

    expect(names(fittingModels(all, EDIT))).not.toContain('nano-banana-x')
    expect(resolveModel(all, 'nano-banana-x', EDIT)).toMatchObject({
      kind: 'exact',
      model: { name: 'nano-banana-x' },
    })
  })
})

describe('fittingModels', () => {
  const REQUESTS: [TaskType, ModelRequest][] = [
    ['text-to-image', GENERATE],
    ['image-to-image', EDIT],
    ['text-to-video', VIDEO],
    ['image-to-video', ANIMATE],
    ['video-to-video', EDIT_VIDEO],
  ]

  it.each(REQUESTS)('offers only %s models, cheapest first', (job, request) => {
    const fitting = fittingModels(models, request)

    expect(fitting.length).toBeGreaterThan(10)
    expect(fitting.every(model => model.job === job)).toBe(true)
    const prices = fitting.map(model => model.costUsd)
    expect(prices).toEqual([...prices].sort((a, b) => a - b))
  })

  it('offers only models of the special job asked for', () => {
    expect(
      names(fittingModels(models, special('upscale', EDIT_VIDEO))),
    ).toEqual(
      expect.arrayContaining(['topaz-video-upscale', 'flux-3-video-upscaler']),
    )
    const both = { ...EDIT_VIDEO, supplied: [video, image()] }
    expect(names(fittingModels(models, special('face-swap', both)))).toEqual([
      'ai-video-face-swap',
    ])
  })
})

describe('alternativesTo', () => {
  it('is the whole family when it has any that can', () => {
    const { models: found, more } = alternativesTo(models, 'nano-banana', EDIT)
    expect(names(found).sort()).toEqual(NANO_EDITORS)
    expect(more).toBe(0)
  })

  it('is the cheapest of the rest otherwise, with how many more', () => {
    const found = alternativesTo(models, 'veo3-text-to-video', EDIT)
    const all = fittingModels(models, EDIT)

    expect(found.models).toEqual(all.slice(0, 3))
    expect(found.more).toBe(all.length - 3)
  })
})

describe('modelsToList', () => {
  it('lists the general models of a kind and counts the variants left out', () => {
    const listed = modelsToList(models, {
      taskType: 'video-to-video',
      query: null,
    })
    expect(listed.models.every(m => m.job === 'video-to-video')).toBe(true)
    expect(listed.models.length + listed.hidden).toBe(
      models.filter(m => m.job === 'video-to-video').length,
    )
  })

  it('lists a special job when asked for it, or for a name with no other', () => {
    const upscalers = modelsToList(models, {
      taskType: null,
      specialJob: 'upscale',
      query: null,
    })
    expect(upscalers.models).toHaveLength(14)
    expect(
      names(modelsToList(models, { taskType: null, query: 'topaz' }).models),
    ).toHaveLength(8)
  })

  it('takes "edit" for the kind, not for part of a name', () => {
    const listed = modelsToList(models, {
      taskType: 'image-to-image',
      query: 'edit',
    })
    expect(names(listed.models)).toContain('flux-redux')
  })

  it('has nothing for a name there is not', () => {
    expect(
      modelsToList(models, { taskType: null, query: 'unicorn' }).models,
    ).toEqual([])
  })
})

describe('namesModel', () => {
  it('is false for words that only say the job', () => {
    expect(namesModel('a video edit model')).toBe(false)
    expect(namesModel('wan video edit')).toBe(true)
  })
})

it('keeps every family of every kind short enough for one reply', () => {
  for (const taskType of TASK_TYPES) {
    const { models: listed } = modelsToList(models, { taskType, query: null })
    for (const family of new Set(listed.map(model => familyOf(model.name)))) {
      const lines = listed
        .filter(model => familyOf(model.name) === family)
        .map((model, i) => `${i + 1}. **${model.name}**: from $0.0000`)
      expect(lines.join('\n').length).toBeLessThan(1300)
    }
  }
})
