import { extractLinks, parseStorageUrl } from 'src/generation/media/links'

describe('extractLinks', () => {
  it('classifies images, videos and pages by extension', () => {
    const links = extractLinks(
      [
        'https://a.com/x.png',
        'https://a.com/x.jpg',
        'https://a.com/x.jpeg',
        'https://a.com/x.webp',
        'https://a.com/x.gif',
        'https://b.com/x.mp4',
        'https://b.com/x.mov',
        'https://b.com/x.webm',
        'https://b.com/x.m4v',
        'https://c.com/watch',
        'https://c.com/doc.pdf',
        'https://c.com',
      ].join(' '),
    )

    expect(links.map(l => l.kind)).toEqual([
      'image',
      'image',
      'image',
      'image',
      'image',
      'video',
      'video',
      'video',
      'video',
      'page',
      'page',
      'page',
    ])
  })

  it('reports the host', () => {
    expect(extractLinks('see http://Example.com:8080/a.png')).toEqual([
      {
        url: 'http://Example.com:8080/a.png',
        kind: 'image',
        host: 'example.com',
      },
    ])
  })

  it('ignores the case of extensions and the scheme', () => {
    expect(
      extractLinks('HTTPS://a.com/PHOTO.PNG https://a.com/Clip.MOV'),
    ).toEqual([
      { url: 'HTTPS://a.com/PHOTO.PNG', kind: 'image', host: 'a.com' },
      { url: 'https://a.com/Clip.MOV', kind: 'video', host: 'a.com' },
    ])
  })

  it('ignores the query string and fragment when classifying', () => {
    const [image, page] = extractLinks(
      'https://cdn.discordapp.com/a/b.png?ex=1&is=2&hm=3 https://a.com/page?file=x.png#y.mp4',
    )
    expect(image.kind).toBe('image')
    expect(image.url).toBe('https://cdn.discordapp.com/a/b.png?ex=1&is=2&hm=3')
    expect(page.kind).toBe('page')
  })

  it('strips trailing punctuation', () => {
    const urls = extractLinks(
      'look at https://a.com/x.png. Or https://b.com/y.mp4, then https://c.com/z! Really https://d.com/w?',
    ).map(l => l.url)
    expect(urls).toEqual([
      'https://a.com/x.png',
      'https://b.com/y.mp4',
      'https://c.com/z',
      'https://d.com/w',
    ])
  })

  it('strips Discord angle brackets', () => {
    expect(
      extractLinks('<https://a.com/x.png> and <https://b.com/y>.'),
    ).toEqual([
      { url: 'https://a.com/x.png', kind: 'image', host: 'a.com' },
      { url: 'https://b.com/y', kind: 'page', host: 'b.com' },
    ])
  })

  it('strips markdown wrapping but keeps balanced parentheses', () => {
    const urls = extractLinks(
      '[pic](https://a.com/x.png) (see https://b.com/y.mp4) **https://c.com/z** https://en.wikipedia.org/wiki/Foo_(bar) ||https://d.com/s.gif||',
    ).map(l => l.url)
    expect(urls).toEqual([
      'https://a.com/x.png',
      'https://b.com/y.mp4',
      'https://c.com/z',
      'https://en.wikipedia.org/wiki/Foo_(bar)',
      'https://d.com/s.gif',
    ])
  })

  it('de-duplicates, keeping the first position', () => {
    const urls = extractLinks(
      'https://a.com/x.png https://b.com/y <https://a.com/x.png> https://a.com/x.png.',
    ).map(l => l.url)
    expect(urls).toEqual(['https://a.com/x.png', 'https://b.com/y'])
  })

  it('skips text that is not a valid URL', () => {
    expect(extractLinks('https:// and http://:80 nothing here')).toEqual([])
    expect(extractLinks('no links')).toEqual([])
    expect(extractLinks('ftp://a.com/x.png')).toEqual([])
  })

  it('finds links across lines', () => {
    expect(
      extractLinks(
        'first\nhttps://a.com/x.png\nsecond https://a.com/y.mp4',
      ).map(l => l.kind),
    ).toEqual(['image', 'video'])
  })
})

describe('parseStorageUrl', () => {
  const base = 'https://storage.lilnas.io'

  it('splits the bucket and key', () => {
    expect(
      parseStorageUrl('https://storage.lilnas.io/tdr-bot/gen/a/b.mp4', base),
    ).toEqual({ bucket: 'tdr-bot', key: 'gen/a/b.mp4' })
  })

  it('ignores the query and decodes the key', () => {
    expect(
      parseStorageUrl(
        'https://storage.lilnas.io/tdr-bot/my%20clip.mp4?X-Amz=1',
        base,
      ),
    ).toEqual({ bucket: 'tdr-bot', key: 'my clip.mp4' })
  })

  it('accepts a base with a trailing slash or a path', () => {
    expect(
      parseStorageUrl('https://storage.lilnas.io/b/k.png', `${base}/`),
    ).toEqual({ bucket: 'b', key: 'k.png' })
    expect(
      parseStorageUrl('https://x.io/s3/b/k.png', 'https://x.io/s3'),
    ).toEqual({ bucket: 'b', key: 'k.png' })
  })

  it('returns null for another host, scheme or port', () => {
    expect(parseStorageUrl('https://evil.io/b/k.png', base)).toBeNull()
    expect(
      parseStorageUrl('https://storage.lilnas.io.evil.io/b/k.png', base),
    ).toBeNull()
    expect(parseStorageUrl('http://storage.lilnas.io/b/k.png', base)).toBeNull()
    expect(
      parseStorageUrl('https://storage.lilnas.io:9000/b/k.png', base),
    ).toBeNull()
  })

  it('returns null without a bucket and a key', () => {
    expect(parseStorageUrl('https://storage.lilnas.io', base)).toBeNull()
    expect(parseStorageUrl('https://storage.lilnas.io/', base)).toBeNull()
    expect(parseStorageUrl('https://storage.lilnas.io/bucket', base)).toBeNull()
    expect(
      parseStorageUrl('https://storage.lilnas.io/bucket/', base),
    ).toBeNull()
  })

  it('returns null for traversal and bad encodings', () => {
    expect(
      parseStorageUrl('https://storage.lilnas.io/b/%2e%2e/secret', base),
    ).toBeNull()
    expect(
      parseStorageUrl('https://storage.lilnas.io/b/%E0%A4%A', base),
    ).toBeNull()
  })

  it('returns null for text that is not a URL', () => {
    expect(parseStorageUrl('not a url', base)).toBeNull()
    expect(parseStorageUrl('https://storage.lilnas.io/b/k', 'nope')).toBeNull()
  })
})
