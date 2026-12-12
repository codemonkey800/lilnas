import { formatUsd, roundUsd } from 'src/generation/money'

describe('roundUsd', () => {
  it('rounds to 4 decimals', () => {
    expect(roundUsd(0.12345678)).toBe(0.1235)
    expect(roundUsd(1.00005)).toBe(1.0001)
    expect(roundUsd(0.1 + 0.2)).toBe(0.3)
  })

  it('keeps values that already fit', () => {
    expect(roundUsd(4.5)).toBe(4.5)
    expect(roundUsd(0)).toBe(0)
  })
})

describe('formatUsd', () => {
  it.each([
    [4.5, '$4.50'],
    [0.25, '$0.25'],
    [0.1, '$0.10'],
    [0.003, '$0.003'],
    [0.0052, '$0.0052'],
    [0.05, '$0.05'],
    [0.0999, '$0.0999'],
    [12, '$12.00'],
    [0, '$0'],
  ])('formats %p as %s', (input, expected) => {
    expect(formatUsd(input)).toBe(expected)
  })

  it('rounds sub-cent noise away', () => {
    expect(formatUsd(0.00001)).toBe('$0')
    expect(formatUsd(0.1 + 0.2)).toBe('$0.30')
  })
})
