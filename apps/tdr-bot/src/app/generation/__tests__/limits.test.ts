import {
  buildLimitsPatch,
  DEFAULT_LIMITS,
  isDirty,
  LIMIT_KEYS,
  type Limits,
  toDraft,
  validateLimits,
} from 'src/app/generation/limits'
import { DEFAULT_GENERATION_SETTINGS } from 'src/generation/settings/generation-settings.service'

const SAVED: Limits = {
  autoRunMaxUsd: 0.25,
  dailyCapUsd: 10,
  maxConcurrentPerUser: 2,
  maxConcurrentTotal: 4,
}

describe('generation limits', () => {
  it('resets to the same values the server seeds', () => {
    for (const key of LIMIT_KEYS) {
      expect(DEFAULT_LIMITS[key]).toBe(DEFAULT_GENERATION_SETTINGS[key])
    }
  })

  it('writes money with two decimals, or more when stored with them', () => {
    expect(toDraft(SAVED)).toEqual({
      autoRunMaxUsd: '0.25',
      dailyCapUsd: '10.00',
      maxConcurrentPerUser: '2',
      maxConcurrentTotal: '4',
    })
    expect(toDraft({ ...SAVED, autoRunMaxUsd: 0.0078 }).autoRunMaxUsd).toBe(
      '0.0078',
    )
  })

  it('is clean until a value changes, however it is written', () => {
    const draft = toDraft(SAVED)

    expect(isDirty(draft, SAVED)).toBe(false)
    expect(isDirty({ ...draft, dailyCapUsd: '10' }, SAVED)).toBe(false)
    expect(isDirty({ ...draft, dailyCapUsd: ' $10.0 ' }, SAVED)).toBe(false)
    expect(isDirty({ ...draft, dailyCapUsd: '15' }, SAVED)).toBe(true)
    expect(isDirty({ ...draft, dailyCapUsd: 'ten' }, SAVED)).toBe(true)
    expect(isDirty({ ...draft, maxConcurrentTotal: '' }, SAVED)).toBe(true)
  })

  it('patches only what changed, as numbers', () => {
    expect(
      buildLimitsPatch(
        { ...toDraft(SAVED), autoRunMaxUsd: '.5', maxConcurrentTotal: '6' },
        SAVED,
      ),
    ).toEqual({ autoRunMaxUsd: 0.5, maxConcurrentTotal: 6 })
    expect(buildLimitsPatch(toDraft(SAVED), SAVED)).toEqual({})
  })

  it('accepts the saved values and zero dollars', () => {
    expect(validateLimits(toDraft(SAVED))).toEqual({})
    expect(validateLimits({ ...toDraft(SAVED), autoRunMaxUsd: '0' })).toEqual(
      {},
    )
  })

  it('says what a good value looks like', () => {
    expect(
      validateLimits({
        autoRunMaxUsd: '-1',
        dailyCapUsd: 'ten',
        maxConcurrentPerUser: '1.5',
        maxConcurrentTotal: '0',
      }),
    ).toEqual({
      autoRunMaxUsd: 'Enter an amount in dollars, like 0.25.',
      dailyCapUsd: 'Enter an amount in dollars, like 10.00.',
      maxConcurrentPerUser: 'Enter a whole number from 1 to 20.',
      maxConcurrentTotal: 'Enter a whole number from 1 to 20.',
    })
    expect(validateLimits({ ...toDraft(SAVED), dailyCapUsd: '1001' })).toEqual({
      dailyCapUsd: 'Enter an amount up to $1000.00.',
    })
  })

  it('keeps the per-person limit within the overall one', () => {
    expect(
      validateLimits({ ...toDraft(SAVED), maxConcurrentPerUser: '5' }),
    ).toEqual({
      maxConcurrentPerUser:
        'Per person can’t be more than the 4 allowed overall.',
    })
  })
})
