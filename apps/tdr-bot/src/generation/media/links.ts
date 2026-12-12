export type LinkKind = 'image' | 'video' | 'page'

export interface FoundLink {
  url: string
  kind: LinkKind
  host: string
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'webm', 'm4v'])

/** Never part of a link when they end it: sentence and markdown punctuation. */
const TRAILING_PUNCTUATION = new Set([
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  "'",
  '"',
  '*',
  '~',
  '|',
])
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

function count(text: string, char: string): number {
  return text.split(char).length - 1
}

/** Drops trailing punctuation, and closing brackets that have no opener. */
function trimTrailing(url: string): string {
  let result = url
  while (result.length > 0) {
    const last = result[result.length - 1]
    const opener = CLOSERS[last]
    const unbalanced = opener && count(result, last) > count(result, opener)
    if (!TRAILING_PUNCTUATION.has(last) && !unbalanced) break
    result = result.slice(0, -1)
  }
  return result
}

function kindOf(pathname: string): LinkKind {
  const extension = pathname.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase()
  if (extension && IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (extension && VIDEO_EXTENSIONS.has(extension)) return 'video'
  return 'page'
}

/**
 * Every http(s) URL in the text, de-duplicated, in order, with trailing
 * punctuation and Discord's `<…>` wrapping removed. The kind comes from the
 * path's extension; the query is ignored. Invalid URLs are skipped.
 */
export function extractLinks(text: string): FoundLink[] {
  const found = new Map<string, FoundLink>()

  for (const match of text.matchAll(/https?:\/\/[^\s<>]+/gi)) {
    const url = trimTrailing(match[0])
    if (found.has(url)) continue

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      continue
    }

    found.set(url, {
      url,
      kind: kindOf(parsed.pathname),
      host: parsed.hostname,
    })
  }

  return [...found.values()]
}

/**
 * Bucket and key when the URL points into our public storage (`publicBase`,
 * e.g. https://storage.lilnas.io), whose paths are `/<bucket>/<key>`.
 */
export function parseStorageUrl(
  url: string,
  publicBase: string,
): { bucket: string; key: string } | null {
  let target: URL
  let base: URL
  try {
    target = new URL(url)
    base = new URL(publicBase)
  } catch {
    return null
  }
  if (target.origin !== base.origin) return null

  const basePath = base.pathname.replace(/\/+$/, '')
  if (
    target.pathname !== basePath &&
    !target.pathname.startsWith(`${basePath}/`)
  ) {
    return null
  }

  let segments: string[]
  try {
    segments = target.pathname
      .slice(basePath.length)
      .split('/')
      .filter((_, index) => index > 0)
      .map(decodeURIComponent)
  } catch {
    return null
  }

  if (segments.some(segment => segment === '.' || segment === '..')) {
    return null
  }

  const [bucket, ...rest] = segments
  const key = rest.join('/')
  if (!bucket || !key || rest[rest.length - 1] === '') return null

  return { bucket, key }
}
