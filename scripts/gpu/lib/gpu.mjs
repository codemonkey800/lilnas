// Shared helpers for CLIs that use lilnas-gpu (the 4090 box, 192.168.1.97):
// gpu-comfy and gpu-blender. Dependency-free Node, meant to run on
// lilnas, which is on the box's LAN.
//
//   ensureAwake()          send Wake-on-LAN if the box is asleep and wait
//   takeJobLock(app)       tell the box's idle check a job is running
//   outputDir(app, ms)     /storage/files/gpu/<app>/<date>/, made if missing
//   copyFromBox(app, ...)  scp files from the box into that directory
//   publicUrl(path)        the files.lilnas.io link for a local path
//   boxScript(script, ...) run a bash script on the box over SSH, line by line
//
// A job lock is `lilnas-gpu-job hold` (infra/gpu/job-lock.sh) kept running
// over SSH: the box counts it as busy for as long as the SSH connection lives,
// so a crashed or killed CLI releases it by dying. `ssh host cmd` leaves no
// login record, so without a lock the box would suspend 30 minutes after the
// last GPU activity even if a job is still waiting on something else.

import { spawn, spawnSync } from 'node:child_process'
import dgram from 'node:dgram'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import { relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'

import { dateDir } from '../../../infra/comfy/comfy-api.mjs'

export const BOX_HOST = process.env.GPU_BOX_HOST ?? '192.168.1.97'
export const BOX_MAC = 'c8:7f:54:09:90:40'
export const BROADCAST = '192.168.1.255'
export const OUT_ROOT = process.env.GPU_OUT_ROOT ?? '/storage/files/gpu'
export const FILES_BASE_URL = 'https://files.lilnas.io/gpu'

export const SSH_OPTS = [
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=5',
  '-o',
  'ServerAliveInterval=15',
]

export const sleep = ms => new Promise(r => setTimeout(r, ms))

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

/** True when the box answers on SSH. */
export const boxUp = () => tcpOpen(BOX_HOST, 22)

export function sendWol() {
  const packet = Buffer.concat([
    Buffer.alloc(6, 0xff),
    ...Array(16).fill(Buffer.from(BOX_MAC.replaceAll(':', ''), 'hex')),
  ])
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4')
    sock.once('error', reject)
    sock.bind(() => {
      sock.setBroadcast(true)
      sock.send(packet, 9, BROADCAST, err => {
        sock.close()
        return err ? reject(err) : resolve()
      })
    })
  })
}

/**
 * Wakes the box if `isReady()` is false (default: SSH answers) and waits up to
 * `timeoutMs` for it. Resends the packet every 20 s. Returns true if it had to
 * wake the box, false if it was already up; throws on timeout.
 */
export async function ensureAwake({
  isReady = boxUp,
  timeoutMs = 180000,
  log = () => {},
} = {}) {
  if (await isReady()) return false
  log('lilnas-gpu is asleep, sending Wake-on-LAN')
  const start = Date.now()
  let lastSent = 0
  while (Date.now() - start < timeoutMs) {
    if (Date.now() - lastSent > 20000) {
      await sendWol()
      lastSent = Date.now()
    }
    await sleep(2000)
    if (await isReady()) {
      log(`lilnas-gpu is up (${Math.round((Date.now() - start) / 1000)}s)`)
      return true
    }
  }
  throw new Error(`lilnas-gpu did not come up within ${timeoutMs / 1000}s`)
}

/**
 * Takes a job lock on the box. Returns { release } or null when the lock could
 * not be taken (box without lilnas-gpu-job installed, SSH refused): the caller
 * should carry on, since ComfyUI's own queue still keeps the box awake.
 */
export async function takeJobLock(
  app,
  { maxSeconds = 14400, log = () => {} } = {},
) {
  const child = spawn(
    'ssh',
    [...SSH_OPTS, BOX_HOST, 'lilnas-gpu-job', 'hold', app, String(maxSeconds)],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )
  const stop = () => {
    child.stdin.destroy()
    child.kill('SIGTERM')
  }
  process.once('exit', stop)
  const locked = await new Promise(resolvePromise => {
    let out = ''
    const timer = setTimeout(() => resolvePromise(false), 20000)
    child.stdout.on('data', d => {
      out += d
      if (out.includes('locked')) {
        clearTimeout(timer)
        resolvePromise(true)
      }
    })
    child.once('exit', () => {
      clearTimeout(timer)
      resolvePromise(false)
    })
  })
  if (!locked) {
    stop()
    log('could not take a job lock on lilnas-gpu; continuing without one')
    return null
  }
  return {
    release() {
      process.removeListener('exit', stop)
      stop()
    },
  }
}

/** Runs `fn` while holding a job lock for `app`; the lock is always released. */
export async function withJobLock(app, fn, opts) {
  const lock = await takeJobLock(app, opts)
  try {
    return await fn()
  } finally {
    lock?.release()
  }
}

/** /storage/files/gpu/<app>/<date>/, created. `ms` picks the date. */
export function outputDir(app, ms = Date.now()) {
  const dir = resolve(OUT_ROOT, app, dateDir(ms))
  mkdirSync(dir, { recursive: true })
  return dir
}

/** files.lilnas.io link for a path under OUT_ROOT, or null for any other path. */
export function publicUrl(path) {
  const rel = relative(OUT_ROOT, resolve(path))
  if (rel.startsWith('..')) return null
  return `${FILES_BASE_URL}/${rel.split('/').map(encodeURIComponent).join('/')}`
}

/**
 * Copies files from the box (absolute remote paths) into
 * /storage/files/gpu/<app>/<date>/ with scp. Returns the local paths.
 */
export function copyFromBox(app, remotePaths, { ms = Date.now() } = {}) {
  const dir = outputDir(app, ms)
  const copied = []
  for (const remote of remotePaths) {
    const res = spawnSync(
      'scp',
      ['-q', ...SSH_OPTS, `${BOX_HOST}:${remote}`, `${dir}/`],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    )
    if (res.status !== 0) throw new Error(`scp ${remote} failed`)
    copied.push(`${dir}/${remote.split('/').pop()}`)
  }
  return copied
}

/**
 * Runs a bash script on the box (sent on stdin, so there is no quoting to get
 * wrong and the box's login shell does not matter). Output lines go to
 * `onLine(line, stream)`. Returns { child, done } where `done` resolves to the
 * exit code, so the caller can kill the child to abort. Take a job lock
 * around anything long: this leaves no login record either.
 */
export function boxScript(script, { onLine = () => {} } = {}) {
  const child = spawn('ssh', [...SSH_OPTS, BOX_HOST, 'bash', '-s'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.end(script)
  for (const stream of ['stdout', 'stderr']) {
    createInterface({ input: child[stream] }).on('line', line =>
      onLine(line, stream),
    )
  }
  const done = new Promise((resolvePromise, reject) => {
    child.once('error', reject)
    child.once('close', code => resolvePromise(code ?? 1))
  })
  return { child, done }
}
