import { TaskType } from 'src/generation/generation.types'
import {
  cleanForReply,
  closestFamilies,
  formatFamilies,
  formatModels,
  formatNoMatch,
  formatOverview,
  ListedModel,
  MAX_REPLY_CHARS,
  summariseFamilies,
} from 'src/llm/skills/generation/format'

const model = (
  name: string,
  costUsd: number,
  family = 'flux',
  taskType: TaskType = 'text-to-image',
  dynamicPricing = false,
): ListedModel => ({ name, family, costUsd, dynamicPricing, taskType })

describe('summariseFamilies', () => {
  it('counts each family and orders them cheapest first', () => {
    expect(
      summariseFamilies([
        model('a', 0.5, 'wan'),
        model('b', 0.003, 'flux'),
        model('c', 0.02, 'flux'),
      ]),
    ).toEqual([
      { family: 'flux', count: 2, fromUsd: 0.003 },
      { family: 'wan', count: 1, fromUsd: 0.5 },
    ])
  })
})

describe('formatOverview', () => {
  it('has one line per task type with its count and lowest price', () => {
    const text = formatOverview([
      model('a', 0.003),
      model('b', 0.04),
      model('c', 0.7, 'wan', 'video-to-video'),
    ])

    expect(text).toContain('- **text to image**: 2 models, from $0.003')
    expect(text).toContain('- **video to video**: 1 model, from $0.70')
    expect(text).not.toContain('image to video')
    expect(text).toContain('ask for a kind')
  })

  it('names the query when grouping a narrowed result', () => {
    expect(formatOverview([model('a', 0.003)], 'flux')).toContain(
      '1 model match "flux"',
    )
  })
})

describe('formatFamilies', () => {
  it('lists families cheapest first, then how to ask for one', () => {
    const text = formatFamilies(
      [
        model('a', 0.04, 'seedream'),
        model('b', 0.003, 'flux'),
        model('c', 0.02, 'flux'),
      ],
      'text-to-image',
    )

    expect(text).toContain('3 text to image models')
    expect(text).toContain(
      '- **flux**: 2 models, from $0.003\n- **seedream**: 1 model, from $0.04',
    )
    expect(text).toMatch(/ask for a family to see its models\.$/)
  })

  it('stays under the limit when there are hundreds of families', () => {
    const models = Array.from({ length: 300 }, (_, i) =>
      model(`m${i}`, i / 1000, `family-number-${i}`),
    )
    const text = formatFamilies(models, 'text-to-image')

    expect(text.length).toBeLessThanOrEqual(MAX_REPLY_CHARS)
    expect(text).toMatch(/\n- …and \d+ more\n\nask for a family/)
  })
})

describe('formatModels', () => {
  it('lists one line per model, cheapest first, with from-prices', () => {
    const text = formatModels(
      [
        model('wan2.7-video-edit', 0.1, 'wan2.7', 'video-to-video', true),
        model('ai-captions', 0.03, 'tools', 'video-to-video'),
      ],
      'video-to-video',
    )

    expect(text.split('\n')).toEqual([
      'video to video models:',
      '- **ai-captions**: $0.03',
      '- **wan2.7-video-edit**: from $0.10',
    ])
  })

  it('shows each model`s task type when none was asked for', () => {
    expect(formatModels([model('flux-schnell', 0.003)], null, 'flux')).toBe(
      'models matching "flux":\n- **flux-schnell** (text to image): $0.003',
    )
  })

  it('stays under the limit however long the names are', () => {
    const models = Array.from({ length: 80 }, (_, i) =>
      model(`${'long-name-'.repeat(5)}${i}`, i / 100),
    )

    expect(formatModels(models, 'text-to-image').length).toBeLessThanOrEqual(
      MAX_REPLY_CHARS,
    )
  })
})

describe('formatNoMatch', () => {
  it('says nothing matched and names the closest families', () => {
    const text = formatNoMatch('text-to-image', 'banana', [
      { family: 'flux', count: 3, fromUsd: 0.003 },
      { family: 'wan', count: 1, fromUsd: 0.1 },
    ])

    expect(text).toContain('text to image models matching "banana"')
    expect(text).toContain('flux, wan')
  })

  it('does not mention families when there are none', () => {
    expect(formatNoMatch(null, null, [])).toBe("i couldn't find any models.")
  })
})

describe('closestFamilies', () => {
  const families = [
    { family: 'flux-2', count: 2, fromUsd: 0.015 },
    { family: 'seedream', count: 1, fromUsd: 0.04 },
    { family: 'wan2.7', count: 5, fromUsd: 0.1 },
  ]

  it('puts families that look like the query first', () => {
    expect(closestFamilies(families, 'fluxx')[0].family).toBe('flux-2')
  })

  it('falls back to the biggest families when nothing looks alike', () => {
    expect(closestFamilies(families, 'qqqq').map(f => f.family)).toEqual([
      'wan2.7',
      'flux-2',
      'seedream',
    ])
  })
})

describe('cleanForReply', () => {
  it('removes mentions, markup and line breaks', () => {
    expect(cleanForReply('`@everyone`\n<@123> *hi*')).toBe('everyone 123 hi')
  })
})
