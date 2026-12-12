// Poly Haven (https://polyhaven.com) asset search and download planning for
// gpu-blender. The API (api.polyhaven.com, github.com/Poly-Haven/Public-API)
// wants a unique User-Agent; this one names the app and nothing about anyone.
// Assets are CC0. Poly Haven asks commercial users of the API to talk to them
// first (see the Public-API README), so this is for personal use.
//
// planAsset() only builds a plan (files, sizes, roles); the box downloads it
// with infra/gpu/blender/fetch.py, so the files never pass through lilnas.

export const API = 'https://api.polyhaven.com'
export const USER_AGENT = 'lilnas-gpu-blender/1.0'
export const KINDS = { hdri: 'hdris', texture: 'textures', model: 'models' }
const RES_ORDER = [
  '1k',
  '2k',
  '3k',
  '4k',
  '6k',
  '8k',
  '12k',
  '16k',
  '20k',
  '24k',
]

export async function apiGet(path, fetchImpl = fetch) {
  const res = await fetchImpl(`${API}${path}`, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(30000),
  })
  if (res.status === 404)
    throw new Error(`Poly Haven has no such asset (${path})`)
  if (!res.ok) throw new Error(`Poly Haven API ${path}: ${res.status}`)
  return res.json()
}

/**
 * Ranks the assets of one type against a query: every word must occur in the
 * slug, name, tags, categories or description; slug/name hits rank first.
 * `assets` is the /assets?t=<type> object (slug -> info).
 */
export function searchAssets(assets, query, limit = 15) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const scored = []
  for (const [slug, info] of Object.entries(assets)) {
    const title = `${slug} ${info.name ?? ''}`.toLowerCase()
    const rest = [
      ...(info.tags ?? []),
      ...(info.categories ?? []),
      ...(typeof info.category === 'string' ? [info.category] : []),
      info.description ?? '',
    ]
      .join(' ')
      .toLowerCase()
    if (!words.every(w => title.includes(w) || rest.includes(w))) continue
    const score =
      words.filter(w => title.includes(w)).length * 10 +
      Math.log10(1 + (info.download_count ?? 0))
    scored.push({ slug, score, info })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map(({ slug, info }) => ({
    slug,
    name: info.name,
    tags: (info.tags ?? []).slice(0, 6),
    maxRes: maxResLabel(info.max_resolution),
  }))
}

function maxResLabel(max) {
  const side = Array.isArray(max) ? Math.max(...max) : max
  return side ? `${Math.round(side / 1024)}k` : '?'
}

const pick = (options, order) => order.find(f => options[f])

/**
 * Builds the download plan for one asset from its /files/<slug> response.
 * Returns { kind, slug, res, files: [{path, url, size, md5}], roles,
 * totalBytes }. Throws with the available resolutions when `res` is not
 * offered.
 *
 *   hdri     the .hdr at `res`                         role: hdri
 *   texture  diff, nor_gl, arm (else rough), disp       jpg preferred
 *   model    the .blend and its textures, kept under the blend's folder
 */
export function planAsset(kind, slug, res, files) {
  if (!(kind in KINDS))
    throw new Error(`kind must be one of ${Object.keys(KINDS).join(', ')}`)
  const out = []
  const roles = {}
  const add = (role, entry, path) => {
    out.push({ path, url: entry.url, size: entry.size, md5: entry.md5 })
    if (role) roles[role] = path
  }
  const unavailable = options => {
    const have = Object.keys(options).sort(
      (a, b) => RES_ORDER.indexOf(a) - RES_ORDER.indexOf(b),
    )
    return new Error(
      `${slug} has no ${res} ${kind}; available: ${have.join(', ')}`,
    )
  }
  const base = `${kind}/${slug}/${res}`

  if (kind === 'hdri') {
    const options = files.hdri ?? {}
    if (!options[res]) throw unavailable(options)
    const format = pick(options[res], ['hdr', 'exr'])
    const entry = options[res][format]
    add('hdri', entry, `${slug}_${res}.${format}`)
  } else if (kind === 'texture') {
    const maps = {
      diff: 'Diffuse',
      nor_gl: 'nor_gl',
      arm: 'arm',
      rough: 'Rough',
      disp: 'Displacement',
    }
    const wanted = ['diff', 'nor_gl', 'arm']
    if (!files.arm) wanted.push('rough')
    wanted.push('disp')
    let any = false
    for (const role of wanted) {
      const options = files[maps[role]]
      if (!options) continue
      if (!options[res]) throw unavailable(options)
      const format = pick(options[res], ['jpg', 'png', 'exr'])
      add(role, options[res][format], `${slug}_${role}_${res}.${format}`)
      any = true
    }
    if (!any) throw new Error(`${slug} has no PBR maps`)
  } else {
    const options = files.blend ?? {}
    if (!options[res]) throw unavailable(options)
    const entry = options[res].blend
    add('blend', entry, `${slug}_${res}.blend`)
    for (const [rel, inc] of Object.entries(entry.include ?? {}))
      add(null, inc, rel)
  }
  // `base` documents the on-box location: <kind>/<slug>/<res>/ under the cache.
  const totalBytes = out.reduce((sum, f) => sum + (f.size ?? 0), 0)
  return { kind, slug, res, dir: base, files: out, roles, totalBytes }
}

export const humanBytes = n =>
  n >= 2 ** 30
    ? `${(n / 2 ** 30).toFixed(2)} GB`
    : `${(n / 2 ** 20).toFixed(1)} MB`
