import { pickCandidate } from 'src/llm/skills/generation/parse'

const LIST = [
  'nano-banana',
  'nano-banana-2',
  'nano-banana-2-lite',
  'wan2.7-t2v',
]

describe('pickCandidate', () => {
  it.each([
    ['2', 'nano-banana-2'],
    ['the third one', 'nano-banana-2-lite'],
    ['nano banana 2', 'nano-banana-2'],
    ["let's go with nano banana 2 lite please", 'nano-banana-2-lite'],
    ['Use wan 2.7 t2v!', 'wan2.7-t2v'],
  ])('takes "%s" for %s', (text, name) => {
    expect(pickCandidate(text, LIST)).toBe(name)
  })

  it.each([
    'edit this with nano banana 2, make it night',
    'make a cat with nano banana',
    'nano banana 2 but make it blue',
    '9',
    'neither',
  ])('does not take "%s" for a pick', text => {
    expect(pickCandidate(text, LIST)).toBeNull()
  })
})
