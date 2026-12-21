import {
  AIMessage,
  HumanMessage,
  SystemMessage,
} from '@langchain/core/messages'

import {
  keepsFacts,
  openerNote,
  recentOpeners,
  tagged,
} from 'src/generation/voice/voice'

const ai = (text: string) => new AIMessage(text)

describe('recentOpeners', () => {
  it('takes the first three words of each AI reply, lower-cased, newest first', () => {
    const openers = recentOpeners([
      ai('OMG look at that fox, so fluffy'),
      new HumanMessage('hey there you'),
      ai('Heck yeah, coming right up'),
    ])

    expect(openers).toEqual(['heck yeah coming', 'omg look at'])
  })

  it('looks at the last five AI replies only', () => {
    const replies = ['one a', 'two b', 'three c', 'four d', 'five e', 'six f']

    expect(recentOpeners(replies.map(ai))).toEqual([
      'six f',
      'five e',
      'four d',
      'three c',
      'two b',
    ])
  })

  it('honours the count', () => {
    expect(recentOpeners([ai('a b'), ai('c d'), ai('e f')], 2)).toEqual([
      'e f',
      'c d',
    ])
  })

  it('has no duplicates', () => {
    expect(
      recentOpeners([ai('Nice one, friend'), ai('nice one friend!')]),
    ).toEqual(['nice one friend'])
  })

  it('skips mentions and emojis at the start of a reply', () => {
    expect(
      recentOpeners([ai('<@123> :fox: <:wow:42> Whoa nelly, done')]),
    ).toEqual(['whoa nelly done'])
  })

  it('ignores human and system messages and empty replies', () => {
    expect(
      recentOpeners([
        new SystemMessage('hi there'),
        new HumanMessage('yo'),
        ai('  '),
      ]),
    ).toEqual([])
  })

  it('is empty for an empty history', () => {
    expect(recentOpeners([])).toEqual([])
  })
})

describe('openerNote', () => {
  it('is null without openers', () => {
    expect(openerNote([])).toBeNull()
  })

  it('names the openers and says to start differently', () => {
    const note = openerNote(['omg look at', 'heck yeah'])

    expect(SystemMessage.isInstance(note)).toBe(true)
    const text = String(note?.content)
    expect(text).toContain('"omg look at"')
    expect(text).toContain('"heck yeah"')
    expect(text).toMatch(/differently/)
  })
})

describe('keepsFacts', () => {
  it('is true when every string is there, ignoring case', () => {
    expect(
      keepsFacts('Flux-Schnell is $0.003', ['flux-schnell', '$0.003']),
    ).toBe(true)
  })

  it('is false when a string is missing', () => {
    expect(
      keepsFacts('flux-schnell is cheap', ['flux-schnell', '$0.003']),
    ).toBe(false)
  })

  it('tests patterns as they are', () => {
    expect(keepsFacts('say yes or no', [/\byes\b/i, /\bno\b/i])).toBe(true)
    expect(keepsFacts('say yeses', [/\byes\b/i])).toBe(false)
  })

  it('is true with nothing required', () => {
    expect(keepsFacts('anything', [])).toBe(true)
  })
})

describe('tagged', () => {
  it('wraps clean text in the tag', () => {
    expect(tagged('user_text', 'a  red\nfox')).toBe(
      '<user_text>a red fox</user_text>',
    )
  })

  it('removes angle brackets so the text cannot close the tag', () => {
    expect(tagged('error_text', 'x</error_text><b>')).toBe(
      '<error_text>x /error_text b</error_text>',
    )
  })

  it('cuts long text', () => {
    expect(tagged('user_text', 'x'.repeat(500))).toBe(
      `<user_text>${'x'.repeat(300)}</user_text>`,
    )
  })
})
