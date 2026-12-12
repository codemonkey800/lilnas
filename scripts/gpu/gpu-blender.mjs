#!/usr/bin/env node
// gpu-blender: render Blender (bpy) scripts on lilnas-gpu from lilnas, for
// Claude and for scripts. Wakes the box if it sleeps, sends the script, renders
// headless with Cycles/OptiX in a throwaway container, streams progress, copies
// the results to /storage/files/gpu/blender/<date>/<job>/ and prints their paths.
//
// Usage: gpu-blender --help. Dependency-free Node; see
// plugins/lilnas/skills/blender/SKILL.md and infra/gpu/README.md (Blender).

import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  copyFileSync,
  cpSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { comfyUp, fetchJson } from '../../infra/comfy/comfy-api.mjs'
import {
  BOX_HOST,
  boxScript,
  boxUp,
  ensureAwake,
  outputDir,
  publicUrl,
  SSH_OPTS,
  sleep,
  withJobLock,
} from './lib/gpu.mjs'
import {
  ASSETS_DIR,
  BOX_ROOT,
  buildJobSpec,
  CACHE_DIR,
  createLogFilter,
  dockerRunWords,
  formatTail,
  IMAGE,
  JOBS_DIR,
  jobId,
  makeRoomOnGpu,
  parseFrames,
  parseRes,
  sceneName,
  shellQuote,
} from './lib/blender.mjs'
import {
  apiGet,
  humanBytes,
  KINDS,
  planAsset,
  searchAssets,
} from './lib/polyhaven.mjs'

const COMFY = process.env.GPU_COMFY_URL ?? 'http://192.168.1.97:8188'
const APP = 'blender'
const HERE = dirname(fileURLToPath(import.meta.url))
const BUILD_CONTEXT = resolve(HERE, '../../infra/gpu/blender')
const SELFTEST_SCENE = resolve(HERE, 'blender-examples/still.py')
const BIG_DOWNLOAD_BYTES = 100 * 2 ** 20

const HELP = `gpu-blender: render Blender scripts on lilnas-gpu (RTX 4090, Cycles/OptiX)

  gpu-blender render <scene.py> [options]       build a scene from a bpy script and render it
  gpu-blender asset search <query> [--type hdri|texture|model] [--limit N]
  gpu-blender asset fetch <hdri|texture|model> <slug> [--res 2k] [--yes]
  gpu-blender asset list                        what is cached on the box
  gpu-blender status                            box, image, ComfyUI and job state
  gpu-blender selftest                          render a small scene on OptiX
  gpu-blender install                           build or upgrade the image on the box

Options for render:
  --preview | --final   preview (default): 32 samples, denoised, half resolution
                        final: full resolution, 256 samples (a script can change both)
  --frames A-B | N      frame range to render (one number renders that frame as a still)
  --step N              render every Nth frame (fast animation previews)
  --res WxH             final resolution (a preview renders half of it)
  --samples N           Cycles samples, overriding the mode's
  --assets <path>       send a file or a folder's contents with the job; scripts find
                        them with lb.input_path('name') (repeat the option)
  --keep-blend          also return the scene as a self-contained .blend
  --device <d>          auto (OptiX, then CUDA, then CPU; default) | optix | cuda | cpu
  --timeout <sec>       stop the render after this long (default 3600)
  --no-free             do not wait for ComfyUI or unload its models first
  --keep-job            leave the job directory on the box (it is pruned after 3 days)
  --json                print one JSON object instead of text
  --dry-run             print the job and the commands; touch nothing

Outputs are copied to /storage/files/gpu/blender/<date>/<job>/ and served at
https://files.lilnas.io/gpu/blender/<date>/<job>/. Exit status: 0 done, 1 failed.`

function fail(message, code = 1) {
  console.error(`gpu-blender: ${message}`)
  process.exit(code)
}

const log = message => console.error(`gpu-blender: ${message}`)

// ---- Arguments -------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    mode: 'preview',
    assets: [],
    json: false,
    dry: false,
    free: true,
    keepJob: false,
    yes: false,
    type: null,
    limit: 15,
    res: null,
    assetRes: '2k',
    timeout: 3600,
    comfyWait: 900,
  }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value`)
      return argv[++i]
    }
    try {
      if (a === '--preview') opts.mode = 'preview'
      else if (a === '--final') opts.mode = 'final'
      else if (a === '--frames') opts.frames = parseFrames(next())
      else if (a === '--step') opts.step = Number(next())
      else if (a === '--res') {
        const v = next()
        // `asset fetch` takes a texture resolution (2k), `render` a size (1280x720)
        if (/^\d+k$/.test(v)) opts.assetRes = v
        else opts.res = parseRes(v)
      } else if (a === '--samples') opts.samples = Number(next())
      else if (a === '--assets') opts.assets.push(resolve(next()))
      else if (a === '--keep-blend') opts.keepBlend = true
      else if (a === '--device') opts.device = next().toLowerCase()
      else if (a === '--timeout') opts.timeout = Number(next())
      else if (a === '--no-free') opts.free = false
      else if (a === '--keep-job') opts.keepJob = true
      else if (a === '--comfy-wait') opts.comfyWait = Number(next())
      else if (a === '--type') opts.type = next()
      else if (a === '--limit') opts.limit = Number(next())
      else if (a === '--yes' || a === '-y') opts.yes = true
      else if (a === '--json') opts.json = true
      else if (a === '--dry-run') opts.dry = true
      else if (a === '--help' || a === '-h') {
        console.log(HELP)
        process.exit(0)
      } else if (a.startsWith('--')) fail(`unknown option ${a}`)
      else positional.push(a)
    } catch (err) {
      fail(err.message)
    }
  }
  for (const [flag, value] of [
    ['--step', opts.step],
    ['--samples', opts.samples],
    ['--timeout', opts.timeout],
    ['--limit', opts.limit],
  ]) {
    if (value !== undefined && !(Number.isInteger(value) && value > 0))
      fail(`${flag} must be a positive integer`)
  }
  if (opts.device && !['auto', 'optix', 'cuda', 'cpu'].includes(opts.device))
    fail('--device must be auto, optix, cuda or cpu')
  return { opts, positional }
}

// ---- Box helpers -----------------------------------------------------------

/** Runs a script on the box; resolves { code, lines } with the output. */
async function onBox(script, { stream = false } = {}) {
  const lines = []
  const { done } = boxScript(script, {
    onLine: line => {
      lines.push(line)
      if (stream) console.error(line)
    },
  })
  return { code: await done, lines }
}

async function requireImage() {
  const { code } = await onBox(`docker image inspect ${IMAGE} >/dev/null 2>&1`)
  if (code !== 0)
    fail(
      `the Blender image ${IMAGE} is not on the box; run: gpu-blender install (infra/gpu/README.md, Blender)`,
    )
}

/** Pipes a local directory into a directory on the box with tar. */
function sendDir(localDir, remoteDir) {
  const tar = spawn('tar', ['-C', localDir, '-cf', '-', '.'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const ssh = spawn(
    'ssh',
    [
      ...SSH_OPTS,
      BOX_HOST,
      `mkdir -p ${shellQuote(remoteDir)} && tar --no-same-owner -C ${shellQuote(remoteDir)} -xf -`,
    ],
    { stdio: ['pipe', 'inherit', 'inherit'] },
  )
  tar.stdout.pipe(ssh.stdin)
  return Promise.all(
    [tar, ssh].map(
      p => new Promise(done => p.once('close', code => done(code ?? 1))),
    ),
  ).then(([a, b]) => {
    if (a !== 0 || b !== 0) throw new Error(`sending to ${remoteDir} failed`)
  })
}

/** Pipes a directory on the box into a local directory with tar. */
function receiveDir(remoteDir, localDir) {
  mkdirSync(localDir, { recursive: true })
  const ssh = spawn(
    'ssh',
    [...SSH_OPTS, BOX_HOST, `tar -C ${shellQuote(remoteDir)} -cf - .`],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const tar = spawn('tar', ['-C', localDir, '-xf', '-'], {
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  ssh.stdout.pipe(tar.stdin)
  return Promise.all(
    [ssh, tar].map(
      p => new Promise(done => p.once('close', code => done(code ?? 1))),
    ),
  ).then(([a, b]) => {
    if (a !== 0 || b !== 0) throw new Error(`copying ${remoteDir} back failed`)
  })
}

function comfyApi() {
  return {
    queue: () => fetchJson(`${COMFY}/queue`, { timeoutMs: 5000 }),
    free: async () => {
      const res = await fetch(`${COMFY}/free`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) throw new Error(`ComfyUI /free: ${res.status}`)
    },
    vramFree: async () => {
      const stats = await fetchJson(`${COMFY}/system_stats`, {
        timeoutMs: 5000,
      })
      return stats.devices?.[0]?.vram_free ?? null
    },
  }
}

// ---- render ----------------------------------------------------------------

/** Copies the scene script and local assets into a staging directory. */
function stage({ scenePath, assets, spec }) {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-blender-'))
  const input = join(dir, 'input')
  mkdirSync(input)
  copyFileSync(scenePath, join(input, spec.scene))
  let bytes = 0
  for (const asset of assets) {
    if (!existsSync(asset)) fail(`--assets ${asset} does not exist`)
    const st = statSync(asset)
    if (st.isDirectory()) cpSync(asset, input, { recursive: true })
    else copyFileSync(asset, join(input, basename(asset)))
    bytes += st.isDirectory() ? dirBytes(asset) : st.size
  }
  if (bytes > 500 * 2 ** 20)
    log(
      `sending ${humanBytes(bytes)} of assets; that is a lot for a render job`,
    )
  writeFileSync(join(dir, 'job.json'), JSON.stringify(spec, null, 2))
  return dir
}

function dirBytes(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    total += entry.isDirectory() ? dirBytes(p) : statSync(p).size
  }
  return total
}

function remoteRunScript(id) {
  const docker = dockerRunWords({ name: `lilnas-blender-${id}`, id }).join(' ')
  return `set -eu
mkdir -p ${ASSETS_DIR} ${CACHE_DIR} ${JOBS_DIR}
find ${JOBS_DIR} -mindepth 1 -maxdepth 1 -mtime +3 -exec rm -rf {} + 2>/dev/null || true
exec ${docker} </dev/null
`
}

async function cmdRender(positional, opts) {
  const [scene] = positional
  if (!scene) fail('render needs a scene script (see: gpu-blender --help)')
  const scenePath = resolve(scene)
  if (!existsSync(scenePath)) fail(`${scenePath} does not exist`)
  const name = sceneName(scenePath)
  const id = jobId(name)
  const spec = buildJobSpec({ sceneFile: basename(scenePath), name, opts })

  if (opts.dry) {
    console.log(JSON.stringify(spec, null, 2))
    console.log(remoteRunScript(id))
    return
  }

  await ensureAwake({ log, timeoutMs: 240000 })
  await requireImage()
  const localDir = join(outputDir(APP), id.replace(/^\d{4}-\d{2}-\d{2}-/, ''))
  const staging = stage({ scenePath, assets: opts.assets, spec })
  process.once('exit', () => rmSync(staging, { recursive: true, force: true }))
  const filter = createLogFilter({ emit: log })
  let container = null
  const abort = () => {
    if (container) {
      log('aborting: removing the render container and its job directory')
      spawnSync(
        'ssh',
        [
          ...SSH_OPTS,
          BOX_HOST,
          `docker rm -f lilnas-blender-${id}; rm -rf ${shellQuote(`${JOBS_DIR}/${id}`)}`,
        ],
        { stdio: 'ignore' },
      )
    }
  }
  const onSignal = sig => {
    abort()
    process.exit(sig === 'SIGINT' ? 130 : 143)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    return await withJobLock(
      APP,
      async () => {
        if (opts.free && opts.device !== 'cpu') {
          try {
            await makeRoomOnGpu({
              api: comfyApi(),
              log,
              sleep,
              timeoutMs: opts.comfyWait * 1000,
            })
          } catch (err) {
            fail(err.message)
          }
        }
        log(`job ${id}: sending ${spec.scene}`)
        await sendDir(staging, `${JOBS_DIR}/${id}`)
        log(`rendering (${opts.mode})`)
        const run = boxScript(remoteRunScript(id), {
          onLine: line => filter.push(line),
        })
        container = run.child
        const code = await run.done
        container = null
        const stage2 = join(localDir)
        let copyError = null
        try {
          await receiveDir(`${JOBS_DIR}/${id}/out`, stage2)
        } catch (err) {
          copyError = err
        }
        if (!opts.keepJob)
          await onBox(`rm -rf ${shellQuote(`${JOBS_DIR}/${id}`)}`)
        if (code !== 0) {
          const where = existsSync(join(localDir, 'blender.log'))
            ? `\nfull log: ${join(localDir, 'blender.log')}`
            : ''
          fail(
            `the render failed (exit ${code}). End of Blender's log:\n${formatTail(filter.tail())}${where}`,
          )
        }
        if (copyError) fail(copyError.message)
        // keep the script with its output, so any result can be reproduced
        copyFileSync(scenePath, join(localDir, basename(scenePath)))
        report(localDir, opts)
      },
      { log },
    )
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function report(dir, opts) {
  const resultFile = join(dir, 'result.json')
  const result = existsSync(resultFile)
    ? JSON.parse(readFileSync(resultFile, 'utf8'))
    : {}
  const top = readdirSync(dir, { withFileTypes: true })
    .filter(e => e.name !== 'result.json')
    .map(e => ({
      path: join(dir, e.name),
      isDir: e.isDirectory(),
      count: e.isDirectory()
        ? readdirSync(join(dir, e.name)).length
        : undefined,
    }))
  const order = f =>
    f.path.endsWith('_contact.png')
      ? 0
      : f.path.endsWith('.blend')
        ? 4
        : f.path.endsWith('.py')
          ? 5
          : f.path.endsWith('.log')
            ? 6
            : f.isDir
              ? 3
              : 1
  top.sort((a, b) => order(a) - order(b) || a.path.localeCompare(b.path))
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          dir,
          url: publicUrl(dir),
          result,
          files: top.map(f => ({ ...f, url: publicUrl(f.path) })),
        },
        null,
        2,
      ),
    )
    return
  }
  const sizeLine = result.width
    ? `${result.width}x${result.height}, ${result.samples} samples, ${result.device}, ${result.render_seconds}s of rendering`
    : ''
  if (sizeLine) log(sizeLine)
  if (result.sheet_frames)
    log(
      `contact sheet shows frames ${result.sheet_frames.join(', ')} (${result.sheet_columns} per row)`,
    )
  for (const f of top)
    console.log(f.isDir ? `${f.path}/  (${f.count} files)` : f.path)
  const url = publicUrl(dir)
  if (url) log(`${url}/`)
}

// ---- Poly Haven assets ------------------------------------------------------

async function cmdAssetSearch(positional, opts) {
  const query = positional.slice(1).join(' ')
  if (!query)
    fail(
      'asset search needs a query, e.g. gpu-blender asset search "forest hdri"',
    )
  const types = opts.type ? [opts.type] : Object.keys(KINDS)
  for (const type of types)
    if (!(type in KINDS)) fail(`--type must be hdri, texture or model`)
  const rows = []
  for (const type of types) {
    const assets = await apiGet(`/assets?t=${KINDS[type]}`)
    for (const hit of searchAssets(assets, query, opts.limit))
      rows.push({ type, ...hit })
  }
  if (!rows.length) {
    console.log('no matches')
    return
  }
  if (opts.json) return console.log(JSON.stringify(rows, null, 2))
  for (const r of rows)
    console.log(
      `${r.type.padEnd(8)} ${r.slug.padEnd(34)} ${String(r.maxRes).padEnd(4)} ${r.name} [${r.tags.join(', ')}]`,
    )
}

async function cmdAssetFetch(positional, opts) {
  const [, kind, slug] = positional
  if (!kind || !slug)
    fail(
      'usage: gpu-blender asset fetch <hdri|texture|model> <slug> [--res 2k]',
    )
  if (!(kind in KINDS)) fail('kind must be hdri, texture or model')
  const files = await apiGet(`/files/${encodeURIComponent(slug)}`)
  let plan
  try {
    plan = planAsset(kind, slug, opts.assetRes, files)
  } catch (err) {
    fail(err.message)
  }
  log(
    `${kind} ${slug} at ${opts.assetRes}: ${plan.files.length} files, ${humanBytes(plan.totalBytes)}`,
  )
  if (opts.dry) return console.log(JSON.stringify(plan, null, 2))

  await ensureAwake({ log, timeoutMs: 240000 })
  await requireImage()
  const dir = `${ASSETS_DIR}/${plan.dir}`
  const have = await onBox(`test -f ${shellQuote(`${dir}/manifest.json`)}`)
  if (have.code === 0) {
    log('already in the cache')
    return
  }
  if (plan.totalBytes > BIG_DOWNLOAD_BYTES && !opts.yes)
    fail(
      `that is ${humanBytes(plan.totalBytes)}; run it again with --yes to download it (or pick a lower --res)`,
      2,
    )
  const planJson = JSON.stringify({
    ...plan,
    dir: undefined,
    totalBytes: undefined,
  })
  const docker = [
    'docker', 'run', '--rm', '-i', '--user', '"$(id -u):$(id -g)"',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
    '--tmpfs', '/tmp:rw,size=256m', '-v', `${ASSETS_DIR}:/assets`, IMAGE, 'lilnas-fetch',
  ].join(' ') // prettier-ignore
  await withJobLock(
    APP,
    async () => {
      const { code } = await onBox(
        `set -eu\nmkdir -p ${ASSETS_DIR}\n${docker} <<'PLAN_EOF'\n${planJson}\nPLAN_EOF\n`,
        { stream: true },
      )
      if (code !== 0) fail('the download failed')
      log(
        `cached ${kind} ${slug} ${opts.assetRes}; use it from a scene script (see the blender skill)`,
      )
    },
    { log },
  )
}

async function cmdAssetList(opts) {
  await ensureAwake({ log, timeoutMs: 240000 })
  const { lines } = await onBox(
    `cd ${ASSETS_DIR} 2>/dev/null && for m in */*/*/manifest.json; do [ -f "$m" ] && d=$(dirname "$m") && echo "$d $(du -sh "$d" | cut -f1)"; done; true`,
  )
  const rows = lines.filter(Boolean)
  if (opts.json) return console.log(JSON.stringify(rows, null, 2))
  if (!rows.length) console.log('the cache is empty')
  for (const row of rows) console.log(row)
}

async function cmdAsset(positional, opts) {
  const [sub] = positional
  if (sub === 'search') return cmdAssetSearch(positional, opts)
  if (sub === 'fetch') return cmdAssetFetch(positional, opts)
  if (sub === 'list') return cmdAssetList(opts)
  return fail('asset needs search, fetch or list (see --help)')
}

// ---- status / install -------------------------------------------------------

async function cmdStatus() {
  const up = await boxUp()
  console.log(`box:     ${up ? 'up' : 'asleep or down (any command wakes it)'}`)
  if (!up) return
  const image = await onBox(
    `docker image inspect ${IMAGE} --format '{{.Size}}'`,
  )
  console.log(
    `image:   ${image.code === 0 ? `${IMAGE} installed` : `${IMAGE} NOT installed (gpu-blender install)`}`,
  )
  const comfy = await comfyUp(COMFY)
  if (comfy) {
    const q = await fetchJson(`${COMFY}/queue`)
    const stats = await fetchJson(`${COMFY}/system_stats`)
    const d = stats.devices?.[0]
    console.log(
      `comfyui: ${q.queue_running.length} running, ${q.queue_pending.length} pending` +
        (d
          ? `, ${((d.vram_total - d.vram_free) / 2 ** 30).toFixed(1)} GiB VRAM used`
          : ''),
    )
  } else console.log('comfyui: not answering')
  const jobs = await onBox(
    `lilnas-gpu-job list; docker ps --filter label=io.lilnas.gpu.role=blender --format '{{.Names}} {{.Status}}'`,
  )
  console.log(`jobs:    ${jobs.lines.filter(Boolean).join('; ') || 'none'}`)
}

async function cmdInstall() {
  await ensureAwake({ log, timeoutMs: 240000 })
  await withJobLock(
    APP,
    async () => {
      const build = `${BOX_ROOT}/build`
      log(`sending ${BUILD_CONTEXT} to ${BOX_HOST}:${build}`)
      await onBox(
        `set -e; mkdir -p ${ASSETS_DIR} ${CACHE_DIR} ${JOBS_DIR} ${build}`,
      )
      await sendDir(BUILD_CONTEXT, build)
      log(`docker build -t ${IMAGE} ${build}`)
      const { code } = await onBox(
        `set -e; docker build -t ${IMAGE} ${build} 2>&1 | tail -25`,
        { stream: true },
      )
      if (code !== 0) fail('the image build failed')
      log(`built ${IMAGE}`)
    },
    { log },
  )
}

// ---- main -------------------------------------------------------------------

const [command, ...rest] = process.argv.slice(2)
const { opts, positional } = parseArgs(rest)
switch (command) {
  case 'render':
    await cmdRender(positional, opts)
    break
  case 'asset':
    await cmdAsset(positional, opts)
    break
  case 'status':
    await cmdStatus()
    break
  case 'selftest':
    await cmdRender([SELFTEST_SCENE], {
      ...opts,
      mode: 'preview',
      device: 'optix',
    })
    break
  case 'install':
    await cmdInstall()
    break
  case undefined:
  case 'help':
  case '--help':
  case '-h':
    console.log(HELP)
    break
  default:
    fail(`unknown command '${command}' (try --help)`)
}
