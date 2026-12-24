import {
  ResponseSanitizer,
  unescapeDiscordTokens,
} from 'src/messages/response/response-sanitizer'

// setup.ts mocks remark and unist-util-visit; these tests need the real ones.
jest.unmock('remark')
jest.unmock('unist-util-visit')

describe('ResponseSanitizer', () => {
  it('keeps "-" list bullets instead of rewriting them to "*"', async () => {
    const content = '- **flux** — $0.01\n- **sdxl** — $0.02\n'

    const result = await new ResponseSanitizer().sanitizeResponse(content)

    expect(result).toBe(content)
  })

  it.each([
    [
      'leading and trailing underscores',
      'https://storage.lilnas.io/generations/_P-diMFY36kmDyo4MRo0J/gen_9VCJ-aRaNNw_-0.png',
    ],
    [
      'underscores in the name',
      'https://storage.lilnas.io/generations/gen_BOxtxEDXItHu-0.mp4',
    ],
  ])('leaves a storage link with %s untouched', async (_, url) => {
    const content = `- **gen_x** done: ${url}\n- other: ${url}.\n`

    const result = await new ResponseSanitizer().sanitizeResponse(content)

    expect(result).toContain(`done: ${url}\n`)
    expect(result).toContain(`other: ${url}.\n`)
  })

  it('keeps the destination of a markdown link', async () => {
    const result = await new ResponseSanitizer().sanitizeResponse(
      'see [here](https://example.com/a_b_c)',
    )

    expect(result).toBe('see [here](<https://example.com/a_b_c>)\n')
  })

  it.each([
    ['is its URL', 'https://example.com/a_b_'],
    ['ends in a URL', 'docs at https://example.com/a_b_'],
  ])('keeps a markdown link working when its text %s', async (_, text) => {
    const result = await new ResponseSanitizer().sanitizeResponse(
      `[${text}](https://example.com/a_b_)`,
    )

    expect(result).toBe(`[${text}](<https://example.com/a_b_>)\n`)
  })

  it('keeps brackets that are part of a bare URL', async () => {
    const content = 'see https://example.com/q?f[_a_]=1 now\n'

    const result = await new ResponseSanitizer().sanitizeResponse(content)

    expect(result).toBe(content)
  })
})

// Inputs are remark's actual output for each token.
describe('unescapeDiscordTokens', () => {
  it.each([
    [
      'animated emoji',
      'whatever 😌\\<a:VIBE:1061801774735966258> ok',
      'whatever 😌<a:VIBE:1061801774735966258> ok',
    ],
    ['timestamp', 'at \\<t:1792439813>', 'at <t:1792439813>'],
    ['styled timestamp', 'at \\<t:1792439813:R>', 'at <t:1792439813:R>'],
  ])('unescapes a %s', (_, escaped, expected) => {
    expect(unescapeDiscordTokens(escaped)).toBe(expected)
  })

  it.each([
    ['static emoji', 'hi <:EZ:781403152258826281>'],
    ['user mention', 'yo <@218579527041941507>'],
    ['tag-like text', 'a \\<a:b> c'],
    ['short id', '\\<a:VIBE:123>'],
  ])('leaves a %s alone', (_, content) => {
    expect(unescapeDiscordTokens(content)).toBe(content)
  })
})
