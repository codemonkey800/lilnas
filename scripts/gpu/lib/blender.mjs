// Pure helpers for gpu-blender (job spec, docker command, progress parsing,
// sharing the GPU with ComfyUI). No SSH or box access here, so the offline
// tests in scripts/gpu/blender.test.mjs can cover them.

import { basename, extname } from 'node:path'

export const BLENDER_VERSION = '5.2.5'
export const IMAGE = `lilnas-gpu-blender:${BLENDER_VERSION}`
export const BOX_ROOT = '/opt/lilnas-gpu/blender'
export const JOBS_DIR = `${BOX_ROOT}/jobs`
export const ASSETS_DIR = `${BOX_ROOT}/assets`
export const CACHE_DIR = `${BOX_ROOT}/cache`

/** '1-24' -> [1, 24]; '12' -> [12, 12]. Throws on anything else. */
export function parseFrames(text) {
  const m = /^(\d+)(?:-(\d+))?$/.exec(text ?? '')
  if (!m) throw new Error(`--frames expects 'N' or 'A-B', got '${text}'`)
  const first = Number(m[1])
  const last = m[2] === undefined ? first : Number(m[2])
  if (last < first)
    throw new Error(`--frames ${text}: last frame is before first`)
  return [first, last]
}

/** '1280x720' -> [1280, 720]. */
export function parseRes(text) {
  const m = /^(\d{2,5})x(\d{2,5})$/.exec(text ?? '')
  if (!m) throw new Error(`--res expects WIDTHxHEIGHT, got '${text}'`)
  return [Number(m[1]), Number(m[2])]
}

/** Output base name for a scene script: 'my scene.py' -> 'my-scene'. */
export function sceneName(path) {
  const base = basename(path, extname(path))
  return (
    base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'scene'
  )
}

const pad = n => String(n).padStart(2, '0')

/** '2026-12-11-142530-name': unique per run, sorts by time, safe in a path. */
export function jobId(name, when = new Date()) {
  const date = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`
  const time = `${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`
  return `${date}-${time}-${name}`
}

/** The job.json the runner (infra/gpu/blender/runner.py) reads. */
export function buildJobSpec({ sceneFile, name, opts }) {
  return {
    scene: sceneFile,
    name,
    mode: opts.mode,
    frames: opts.frames ?? null,
    step: opts.step ?? 1,
    res: opts.res ?? null,
    samples: opts.samples ?? null,
    device: opts.device ?? 'auto',
    keep_blend: Boolean(opts.keepBlend),
    timeout: opts.timeout ?? 3600,
  }
}

/** POSIX single-quote quoting for one word. */
export const shellQuote = word =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)
    ? word
    : `'${String(word).replaceAll("'", `'\\''`)}'`

/**
 * The `docker run` command line for one render, as an array of words. The
 * container gets no network, a read-only root, no capabilities and only the
 * job directory (writable), the asset cache (read-only) and the persistent
 * kernel cache. `--user` is left to the remote shell ($(id -u)).
 */
export function dockerRunWords({ name, id, memory = '32g' }) {
  return [
    'docker',
    'run',
    '--rm',
    '--init',
    '--name',
    name,
    '--label',
    'io.lilnas.gpu.role=blender',
    '--runtime',
    'nvidia',
    '-e',
    'NVIDIA_VISIBLE_DEVICES=all',
    '-e',
    'NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics',
    '--user',
    '"$(id -u):$(id -g)"',
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,size=2g',
    '--memory',
    memory,
    '--pids-limit',
    '2048',
    '-v',
    `${JOBS_DIR}/${id}:/job`,
    '-v',
    `${ASSETS_DIR}:/assets:ro`,
    '-v',
    `${CACHE_DIR}:/cache`,
    IMAGE,
    'lilnas-job',
  ]
}

// Blender 5 logs the render's progress as (with `--log render --log-level info`)
//   00:02.921  render           | Fra: 1 | Remaining: 00:01.75 | Mem: 39M | Sample 48/96
const RENDER_LINE = /^(\d\d:\d\d\.\d+)\s+render\s+\| /

/**
 * Parses one Cycles progress line: { time, frame, remaining, sample, samples },
 * where `time` is Blender's own clock since it started. Null for any other line.
 */
export function parseProgress(line) {
  const m =
    /^(\d\d:\d\d\.\d+)\s+render\s+\| Fra: (\d+)(?: \| Remaining: ([\d:.]+))?.*? \| Sample (\d+)\/(\d+)/.exec(
      line,
    )
  if (!m) return null
  return {
    time: m[1],
    frame: Number(m[2]),
    remaining: m[3] ?? null,
    sample: Number(m[4]),
    samples: Number(m[5]),
  }
}

/** True for lines of the render log category: progress and housekeeping. */
export const isRenderLogLine = line => RENDER_LINE.test(line)

/**
 * Turns a stream of log lines into the CLI's output: LILNAS lines as they come,
 * Cycles progress at most every `everyMs`, the render category's housekeeping
 * ("Updating Shaders", "Saved: ...") dropped, and everything else kept in a
 * ring for the error tail. `emit` prints, `now` is injectable for tests.
 */
export function createLogFilter({
  emit,
  everyMs = 10000,
  now = Date.now,
  keep = 60,
}) {
  const tail = []
  let lastBeat = -Infinity
  let range = null
  return {
    tail: () => tail.slice(),
    push(raw) {
      // The nvidia runtime hook prints this, without a newline, on every
      // container start (any capability set); it is harmless and noisy.
      const line = raw.replace(/^ERROR: init 254 result=11/, '')
      if (!line.trim()) return
      if (/WARNING (HIPEW|CUEW|OPTIXEW) initialization failed/.test(line))
        return // no AMD/other GPU libs
      if (isRenderLogLine(line)) {
        const p = parseProgress(line)
        if (p) {
          const t = now()
          if (t - lastBeat < everyMs) return
          lastBeat = t
          const where = range
            ? `frame ${p.frame} of ${range[0]}-${range[1]}`
            : `frame ${p.frame}`
          emit(
            `${where}, sample ${p.sample}/${p.samples}` +
              (p.remaining ? `, ${p.remaining} left` : ''),
          )
        } else if (/error|fail|out of memory/i.test(line)) {
          tail.push(line)
          emit(line)
        }
        return
      }
      const m = /^LILNAS: frames (\d+)-(\d+)/.exec(line)
      if (m) range = [Number(m[1]), Number(m[2])]
      tail.push(line)
      if (tail.length > keep) tail.shift()
      emit(line.replace(/^LILNAS: /, ''))
    },
  }
}

/** The last `n` lines of the kept log, for an error message. */
export const formatTail = (lines, n = 40) => lines.slice(-n).join('\n')

/**
 * Frees ComfyUI's VRAM before a render, or waits for ComfyUI to go idle.
 * `api` is { queue(), free(), vramFree() } (ComfyUI's /queue, /free and
 * /system_stats); a ComfyUI that is not running needs nothing. Returns
 * 'absent' | 'freed'; throws when ComfyUI stays busy past `timeoutMs`.
 */
export async function makeRoomOnGpu({
  api,
  log,
  sleep,
  timeoutMs = 900000,
  now = Date.now,
  settleMs = 6000,
}) {
  const start = now()
  let lastLog = -Infinity
  for (;;) {
    let q
    try {
      q = await api.queue()
    } catch {
      return 'absent'
    }
    const jobs = q.queue_running.length + q.queue_pending.length
    if (jobs === 0) break
    if (now() - start > timeoutMs) {
      throw new Error(
        `ComfyUI is still busy after ${Math.round(timeoutMs / 1000)}s ` +
          `(${q.queue_running.length} running, ${q.queue_pending.length} pending); ` +
          'its models hold the GPU. Retry once the queue is empty, or pass --no-free to render anyway',
      )
    }
    if (now() - lastLog > 15000) {
      lastLog = now()
      log(
        `waiting for ComfyUI (${q.queue_running.length} running, ${q.queue_pending.length} pending)`,
      )
    }
    await sleep(3000)
  }
  const before = await api.vramFree().catch(() => null)
  await api.free()
  // ComfyUI acts on the request from its worker loop, a moment later.
  const waited = now()
  let after = before
  while (now() - waited < settleMs) {
    await sleep(1000)
    after = await api.vramFree().catch(() => null)
    if (before !== null && after !== null && after > before) break
  }
  if (before !== null && after !== null) {
    const gib = x => (x / 2 ** 30).toFixed(1)
    log(`freed ComfyUI's models: ${gib(before)} -> ${gib(after)} GiB VRAM free`)
  }
  return 'freed'
}
