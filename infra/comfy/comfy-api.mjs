// Dependency-free helpers for ComfyUI's HTTP API, shared by the waker service
// (infra/comfy/waker.mjs, which runs in a container) and the gpu-comfy CLI
// (scripts/gpu/gpu-comfy.mjs). Plain Node 22+: fetch, fs, path.

import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** Keys under a history output node that hold lists of files. */
const FILE_KEYS = ['images', 'gifs', 'videos', 'audio', 'files']

export async function fetchJson(url, { timeoutMs = 5000, ...init } = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(
      `${init.method ?? 'GET'} ${url}: ${res.status} ${body.slice(0, 500)}`,
    )
  }
  return res.json()
}

/** True when ComfyUI answers on `base` (e.g. http://192.168.1.97:8188). */
export async function comfyUp(base, timeoutMs = 2000) {
  try {
    await fetchJson(`${base}/system_stats`, { timeoutMs })
    return true
  } catch {
    return false
  }
}

/**
 * Files a history entry saved to the output directory. `type: temp` files are
 * previews and are skipped. Returns [{ filename, subfolder, type, node }].
 */
export function outputFiles(entry) {
  const files = []
  for (const [node, out] of Object.entries(entry?.outputs ?? {})) {
    for (const key of FILE_KEYS) {
      const list = out?.[key]
      if (!Array.isArray(list)) continue
      for (const f of list) {
        if (f?.type !== 'output' || !f.filename) continue
        files.push({
          filename: f.filename,
          subfolder: f.subfolder ?? '',
          type: f.type,
          node,
        })
      }
    }
  }
  return files
}

/** A history entry's state: 'success', 'error' or 'pending' (still running). */
export function historyState(entry) {
  const status = entry?.status
  if (!status) return 'pending'
  if (status.status_str === 'error') return 'error'
  if (status.completed || status.status_str === 'success') return 'success'
  return 'pending'
}

/** Milliseconds since the epoch at which the prompt started, else `fallback`. */
export function historyTimestamp(entry, fallback = Date.now()) {
  for (const [name, data] of entry?.status?.messages ?? []) {
    if (name === 'execution_start' && typeof data?.timestamp === 'number') {
      return data.timestamp
    }
  }
  return fallback
}

/** YYYY-MM-DD in the process time zone (set TZ for the container). */
export function dateDir(ms = Date.now()) {
  const d = new Date(ms)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * Downloads one output file via /view into `dir`. Skips it when a file of the
 * same name and size is already there (both the waker and the CLI download
 * the same outputs), and writes through a temp name so a reader never sees a
 * partial file. Returns { path, downloaded }.
 */
export async function downloadOutput(
  base,
  file,
  dir,
  { timeoutMs = 600000 } = {},
) {
  const params = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder,
    type: file.type,
  })
  const res = await fetch(`${base}/view?${params}`, {
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok || !res.body) {
    throw new Error(`GET /view ${file.filename}: ${res.status}`)
  }
  const path = join(dir, file.filename)
  const expected = Number(res.headers.get('content-length'))
  const existing = await stat(path).catch(() => null)
  if (existing && expected > 0 && existing.size === expected) {
    await res.body.cancel()
    return { path, downloaded: false }
  }
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${randomBytes(4).toString('hex')}.part`
  try {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp))
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
  return { path, downloaded: true }
}
