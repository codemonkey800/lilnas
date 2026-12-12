// Wake-on-LAN and output sync for lilnas-gpu. Runs on lilnas as the
// comfy-waker container (infra/comfy.yml) with host networking, because the
// magic-packet broadcast cannot leave a bridged container
// (net.ipv4.conf.all.bc_forwarding=0).
//
// It listens on the docker0 gateway (172.17.0.1), so only the host and
// containers reach it; the comfy.lilnas.io gateway (behind lilnas-auth) is its
// only public path. Endpoints:
//   GET  /healthz  200 ok
//   GET  /status   { state, box, comfy }, state is asleep | waking | booting | ready
//   POST /wake     sends a magic packet unless the box is already awake;
//                  rate-limited
//
// While the box is up it also polls ComfyUI's /history every SYNC_INTERVAL_MS
// and copies new outputs over HTTP (/view) into
// OUT_DIR/comfy/<date>/, so images made in the web UI end up on
// files.lilnas.io/gpu/ without SSH keys in the container. Prompts it has
// handled are remembered in STATE_FILE.

import dgram from 'node:dgram'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { dirname, join } from 'node:path'

import {
  comfyUp,
  dateDir,
  downloadOutput,
  fetchJson,
  historyState,
  historyTimestamp,
  outputFiles,
} from './comfy-api.mjs'

const env = (name, fallback) => process.env[name] ?? fallback

const BOX_HOST = env('BOX_HOST', '192.168.1.97')
const BOX_MAC = env('BOX_MAC', 'c8:7f:54:09:90:40')
const BROADCAST = env('BROADCAST', '192.168.1.255')
const WOL_PORT = Number(env('WOL_PORT', '9'))
const COMFY_URL = env('COMFY_URL', `http://${BOX_HOST}:8188`)
const LISTEN_HOST = env('LISTEN_HOST', '172.17.0.1')
const LISTEN_PORT = Number(env('LISTEN_PORT', '8189'))
const OUT_DIR = env('OUT_DIR', '/data/gpu')
const STATE_FILE = env('STATE_FILE', '/state/state.json')
const SYNC_INTERVAL_MS = Number(env('SYNC_INTERVAL_MS', '20000'))
// A wake packet is sent at most once per WAKE_MIN_GAP_MS and WAKE_MAX_PER_HOUR
// times an hour, however many tabs ask.
const WAKE_MIN_GAP_MS = Number(env('WAKE_MIN_GAP_MS', '20000'))
const WAKE_MAX_PER_HOUR = Number(env('WAKE_MAX_PER_HOUR', '30'))
// After a packet the box counts as "waking" (not "asleep") for this long.
const WAKING_WINDOW_MS = 180000
const HISTORY_ITEMS = 50
const KEEP_PROMPTS = 500

const log = (...args) => console.log(new Date().toISOString(), ...args)

// ---- Wake-on-LAN -----------------------------------------------------------

const wakeTimes = []

function magicPacket(mac) {
  const bytes = Buffer.from(mac.replaceAll(':', ''), 'hex')
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)])
}

function sendMagicPacket() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4')
    sock.once('error', err => {
      sock.close()
      reject(err)
    })
    sock.bind(() => {
      sock.setBroadcast(true)
      sock.send(magicPacket(BOX_MAC), WOL_PORT, BROADCAST, err => {
        sock.close()
        if (err) reject(err)
        else resolve()
      })
    })
  })
}

// ---- Status ----------------------------------------------------------------

function tcpOpen(host, port, timeoutMs = 1000) {
  return new Promise(resolve => {
    const sock = net.connect({ host, port })
    const done = ok => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

let lastWake = 0
let cached = { at: 0, value: null }

async function probe() {
  const now = Date.now()
  if (cached.value && now - cached.at < 1000) return cached.value
  const comfy = await comfyUp(COMFY_URL)
  const box = comfy || (await tcpOpen(BOX_HOST, 22))
  let state = 'asleep'
  if (comfy) state = 'ready'
  else if (box) state = 'booting'
  else if (now - lastWake < WAKING_WINDOW_MS) state = 'waking'
  cached = { at: now, value: { state, box, comfy } }
  return cached.value
}

async function wake() {
  const status = await probe()
  if (status.box) return { ...status, sent: false }
  const now = Date.now()
  while (wakeTimes.length && now - wakeTimes[0] > 3600000) wakeTimes.shift()
  if (now - lastWake < WAKE_MIN_GAP_MS) return { ...status, sent: false }
  if (wakeTimes.length >= WAKE_MAX_PER_HOUR) {
    return { ...status, sent: false, limited: true }
  }
  await sendMagicPacket()
  lastWake = now
  wakeTimes.push(now)
  cached = { at: 0, value: null }
  log(`wake: magic packet sent to ${BOX_MAC} via ${BROADCAST}`)
  return { ...(await probe()), sent: true }
}

// ---- Output sync -----------------------------------------------------------

let state = { synced: {} }

async function loadState() {
  try {
    state = JSON.parse(await readFile(STATE_FILE, 'utf8'))
    state.synced ??= {}
  } catch {
    state = { synced: {} }
  }
}

async function saveState() {
  const ids = Object.keys(state.synced)
  if (ids.length > KEEP_PROMPTS) {
    ids
      .sort((a, b) => state.synced[a] - state.synced[b])
      .slice(0, ids.length - KEEP_PROMPTS)
      .forEach(id => delete state.synced[id])
  }
  await mkdir(dirname(STATE_FILE), { recursive: true })
  const tmp = `${STATE_FILE}.tmp`
  await writeFile(tmp, JSON.stringify(state))
  await rename(tmp, STATE_FILE)
}

async function syncOnce() {
  const history = await fetchJson(
    `${COMFY_URL}/history?max_items=${HISTORY_ITEMS}`,
    { timeoutMs: 10000 },
  )
  let dirty = false
  for (const [id, entry] of Object.entries(history)) {
    if (state.synced[id]) continue
    const s = historyState(entry)
    if (s === 'pending') continue
    const files = s === 'success' ? outputFiles(entry) : []
    const dir = join(OUT_DIR, 'comfy', dateDir(historyTimestamp(entry)))
    let failed = false
    for (const file of files) {
      try {
        const { path, downloaded } = await downloadOutput(COMFY_URL, file, dir)
        if (downloaded) log(`sync: ${id} -> ${path}`)
      } catch (err) {
        failed = true
        log(`sync: ${id} ${file.filename} failed: ${err.message}`)
      }
    }
    // A failed download is retried on the next pass.
    if (!failed) {
      state.synced[id] = Date.now()
      dirty = true
    }
  }
  if (dirty) await saveState()
}

let syncing = false
async function syncLoop() {
  if (syncing) return
  syncing = true
  try {
    if ((await probe()).comfy) await syncOnce()
  } catch (err) {
    log(`sync: ${err.message}`)
  } finally {
    syncing = false
  }
}

// ---- HTTP ------------------------------------------------------------------

function send(res, code, body) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

const server = http.createServer(async (req, res) => {
  const path = (req.url ?? '/').split('?')[0]
  try {
    if (req.method === 'GET' && path === '/healthz') {
      res.writeHead(200).end('ok\n')
    } else if (req.method === 'GET' && path === '/status') {
      send(res, 200, await probe())
    } else if (req.method === 'POST' && path === '/wake') {
      send(res, 200, await wake())
    } else {
      send(res, 404, { error: 'not found' })
    }
  } catch (err) {
    log(`${req.method} ${path}: ${err.message}`)
    send(res, 500, { error: 'internal error' })
  }
})

// docker0's address can come up after this container on a reboot.
function listen() {
  server.once('error', err => {
    log(`listen ${LISTEN_HOST}:${LISTEN_PORT}: ${err.message}; retrying in 5s`)
    setTimeout(listen, 5000)
  })
  server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    log(`listening on ${LISTEN_HOST}:${LISTEN_PORT}`)
  })
}

await loadState()
listen()
setInterval(syncLoop, SYNC_INTERVAL_MS)
syncLoop()

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)))
}
