import fs from 'fs'
import path from 'path'
import { parse } from 'yaml'

// Every router with a Host(...) rule under lilnas.io must be exactly one of:
// - gated by lilnas-auth,
// - stripped of lilnas-auth's cookies by lilnas-cookie-strip,
// - dropped: it names a plain headers middleware whose only label is
//   `traefik.http.middlewares.<name>.headers.customrequestheaders.Cookie=`
//   (empty value), which deletes the whole Cookie header without calling the
//   auth backend; only for apps that use no cookies,
// - denied: it names an ipallowlist middleware whose only label is
//   `traefik.http.middlewares.<name>.ipallowlist.sourcerange=127.0.0.1/32`,
//   so Traefik answers 403 to every request and nothing reaches the app
//   (the `<app>-metrics-deny` routers that hide /metrics paths),
// - or named in EXEMPT below with a reason.
// A new open router with none of these therefore fails here instead of
// silently receiving lilnas-auth's session cookies.

const REPO_ROOT = path.resolve(__dirname, '../../../../..')

const GATED = 'lilnas-auth'
const STRIPPED = 'lilnas-cookie-strip'

const EXEMPT: Record<string, string> = {
  auth: "the login UI needs its own lilnas-auth cookies, so it can't have them stripped",
  immich: 'must not depend on auth being up (decided 2026-11-17)',
}

const EXPECTED_DROPPED = ['emby', 'loki-push', 'turbo']

const EXPECTED_DENIED = [
  'equations-metrics-deny',
  'storage-metrics-deny',
  'theater-metrics-deny',
]

const EXPECTED_STRIPPED = [
  'dashcam',
  'equations',
  'storage',
  'tdr-code',
  'theater',
  'theater-ws',
]

type ComposeFile = {
  services?: Record<string, { labels?: string[] | Record<string, unknown> }>
}

type Router = { name: string; file: string; middlewares: string[] }

type MiddlewareLabel = { key: string; value: string; file: string }

function composeFiles(): string[] {
  const files: string[] = []
  const appsDir = path.join(REPO_ROOT, 'apps')
  for (const app of fs.readdirSync(appsDir)) {
    const file = path.join(appsDir, app, 'deploy.yml')
    if (fs.existsSync(file)) files.push(file)
  }
  const infraDir = path.join(REPO_ROOT, 'infra')
  for (const entry of fs.readdirSync(infraDir)) {
    if (entry.endsWith('.yml') && !entry.endsWith('.dev.yml')) {
      files.push(path.join(infraDir, entry))
    }
  }
  return files.sort()
}

// Labels are list entries `key=value` (some quoted; the YAML parser removes
// the quotes) or, in map form, key: value.
function labelEntries(labels: string[] | Record<string, unknown>): string[] {
  if (Array.isArray(labels)) return labels.map(String)
  return Object.entries(labels).map(
    ([key, value]) => `${key}=${value == null ? '' : String(value)}`,
  )
}

function serviceLabelSets(): { file: string; entries: string[] }[] {
  return composeFiles().flatMap(file => {
    const doc = parse(fs.readFileSync(file, 'utf-8')) as ComposeFile | null
    const rel = path.relative(REPO_ROOT, file)
    return Object.values(doc?.services ?? {}).map(service => ({
      file: rel,
      entries: labelEntries(service.labels ?? []).map(e => e.trim()),
    }))
  })
}

const ROUTER_LABEL =
  /^traefik\.http\.routers\.([^.]+)\.(rule|middlewares)=(.*)$/

const MIDDLEWARE_LABEL = /^traefik\.http\.middlewares\.([^.]+)\.([^=]+)=(.*)$/

const DROP_KEY = 'headers.customrequestheaders.Cookie'

const DENY_KEY = 'ipallowlist.sourcerange'
const DENY_RANGE = '127.0.0.1/32'

// Every middleware label in the scanned files, keyed by middleware name.
function collectMiddlewareLabels(): Map<string, MiddlewareLabel[]> {
  const byName = new Map<string, MiddlewareLabel[]>()
  for (const { file, entries } of serviceLabelSets()) {
    for (const entry of entries) {
      const match = MIDDLEWARE_LABEL.exec(entry)
      if (!match) continue
      const [, name, key, value] = match
      if (!name || !key || value === undefined) continue
      const list = byName.get(name) ?? []
      list.push({ key, value, file })
      byName.set(name, list)
    }
  }
  return byName
}

// A drop middleware is one some service labels with an empty Cookie request
// header, which is how Traefik removes that header.
function dropMiddlewareNames(
  labels: Map<string, MiddlewareLabel[]>,
): Set<string> {
  const names = new Set<string>()
  for (const [name, list] of labels) {
    if (list.some(l => l.key === DROP_KEY && l.value === '')) names.add(name)
  }
  return names
}

// A deny middleware is one some service labels with a loopback-only
// ipallowlist. No request reaches Traefik from loopback, so it refuses all.
function denyMiddlewareNames(
  labels: Map<string, MiddlewareLabel[]>,
): Set<string> {
  const names = new Set<string>()
  for (const [name, list] of labels) {
    if (list.some(l => l.key === DENY_KEY && l.value === DENY_RANGE)) {
      names.add(name)
    }
  }
  return names
}

function collectRouters(): Router[] {
  const routers: Router[] = []
  for (const { file: rel, entries } of serviceLabelSets()) {
    const byName = new Map<string, { rule?: string; middlewares: string[] }>()
    for (const entry of entries) {
      const match = ROUTER_LABEL.exec(entry)
      if (!match) continue
      const [, name, kind, value] = match
      if (!name || value === undefined) continue
      const info = byName.get(name) ?? { middlewares: [] }
      if (kind === 'rule') info.rule = value
      else
        info.middlewares = value
          .split(',')
          .map(m => m.trim())
          .filter(Boolean)
      byName.set(name, info)
    }
    for (const [name, info] of byName) {
      if (info.rule && /Host\(`[^`]*\.?lilnas\.io`\)/.test(info.rule)) {
        routers.push({ name, file: rel, middlewares: info.middlewares })
      }
    }
  }
  return routers
}

// A middleware reference may carry a provider suffix (`lilnas-auth@docker`).
function hasMiddleware(router: Router, middleware: string): boolean {
  return router.middlewares.some(
    m => m === middleware || m.startsWith(`${middleware}@`),
  )
}

function hasAnyMiddleware(router: Router, names: Set<string>): boolean {
  return [...names].some(name => hasMiddleware(router, name))
}

describe('router cookie coverage', () => {
  const routers = collectRouters()
  const middlewareLabels = collectMiddlewareLabels()
  const drops = dropMiddlewareNames(middlewareLabels)
  const denies = denyMiddlewareNames(middlewareLabels)

  it('finds the lilnas.io routers (guards the collector itself)', () => {
    const names = routers.map(r => r.name)
    expect(names).toEqual(expect.arrayContaining(['portal', 'dashcam', 'emby']))
    expect(new Set(names).size).toBe(names.length)
  })

  it.each(routers.map(r => [r.name, r] as const))(
    'router %s is exactly one of gated, stripped, dropped, denied or exempt',
    (name, router) => {
      const states = [
        hasMiddleware(router, GATED) ? 'gated' : undefined,
        hasMiddleware(router, STRIPPED) ? 'stripped' : undefined,
        hasAnyMiddleware(router, drops) ? 'dropped' : undefined,
        hasAnyMiddleware(router, denies) ? 'denied' : undefined,
        name in EXEMPT ? 'exempt' : undefined,
      ].filter(Boolean)

      // Message names the router and file so a failure says what to fix.
      expect({ router: `${name} (${router.file})`, states }).toEqual({
        router: `${name} (${router.file})`,
        states: [
          expect.stringMatching(/^(gated|stripped|dropped|denied|exempt)$/),
        ],
      })
      expect(states).toHaveLength(1)
    },
  )

  it('every exemption names a router that still exists, with a reason', () => {
    const names = new Set(routers.map(r => r.name))
    for (const [name, reason] of Object.entries(EXEMPT)) {
      expect({ name, exists: names.has(name) }).toEqual({ name, exists: true })
      expect(reason.length).toBeGreaterThan(0)
    }
  })

  it('the stripped set is exactly the six expected routers', () => {
    const stripped = routers
      .filter(r => hasMiddleware(r, STRIPPED))
      .map(r => r.name)
      .sort()
    expect(stripped).toEqual(EXPECTED_STRIPPED)
  })

  it('the dropped set is exactly the expected routers', () => {
    const dropped = routers
      .filter(r => hasAnyMiddleware(r, drops))
      .map(r => r.name)
      .sort()
    expect(dropped).toEqual(EXPECTED_DROPPED)
  })

  it('every Cookie request-header label is empty (drops, never sets)', () => {
    for (const [name, list] of middlewareLabels) {
      for (const label of list.filter(l => l.key === DROP_KEY)) {
        expect({
          middleware: name,
          file: label.file,
          value: label.value,
        }).toEqual({ middleware: name, file: label.file, value: '' })
      }
    }
  })

  it('a drop middleware sets nothing but the empty Cookie header', () => {
    expect(drops.size).toBeGreaterThan(0)
    for (const name of drops) {
      const labels = (middlewareLabels.get(name) ?? []).map(
        l => `${l.key}=${l.value}`,
      )
      expect({ middleware: name, labels }).toEqual({
        middleware: name,
        labels: [`${DROP_KEY}=`],
      })
    }
  })

  it('a router with a drop middleware has neither lilnas-auth nor lilnas-cookie-strip', () => {
    for (const router of routers.filter(r => hasAnyMiddleware(r, drops))) {
      expect({
        router: router.name,
        gated: hasMiddleware(router, GATED),
        stripped: hasMiddleware(router, STRIPPED),
      }).toEqual({ router: router.name, gated: false, stripped: false })
    }
  })

  it('the denied set is exactly the expected metrics-deny routers', () => {
    const denied = routers
      .filter(r => hasAnyMiddleware(r, denies))
      .map(r => r.name)
      .sort()
    expect(denied).toEqual(EXPECTED_DENIED)
  })

  it('a deny middleware sets nothing but the loopback-only allowlist', () => {
    expect(denies.size).toBeGreaterThan(0)
    for (const name of denies) {
      const labels = (middlewareLabels.get(name) ?? []).map(
        l => `${l.key}=${l.value}`,
      )
      expect({ middleware: name, labels }).toEqual({
        middleware: name,
        labels: [`${DENY_KEY}=${DENY_RANGE}`],
      })
    }
  })

  it('a router with a deny middleware has no other middleware', () => {
    for (const router of routers.filter(r => hasAnyMiddleware(r, denies))) {
      expect({ router: router.name, middlewares: router.middlewares }).toEqual({
        router: router.name,
        middlewares: [expect.stringMatching(/-metrics-deny(@docker)?$/)],
      })
    }
  })
})
