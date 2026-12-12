#!/usr/bin/env node
// gpu-comfy: run ComfyUI workflows on lilnas-gpu from lilnas, for Claude and
// for scripts. Wakes the box if it sleeps, queues an API-format workflow on
// ComfyUI (http://192.168.1.97:8188), waits for it, downloads the outputs to
// /storage/files/gpu/comfy/<date>/ and prints their paths.
//
// Usage: gpu-comfy --help. Dependency-free Node; see
// plugins/lilnas/skills/comfyui/SKILL.md.

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'

import {
  comfyUp,
  downloadOutput,
  fetchJson,
  historyState,
  historyTimestamp,
  outputFiles,
} from '../../infra/comfy/comfy-api.mjs'
import {
  boxUp,
  ensureAwake,
  outputDir,
  publicUrl,
  sleep,
  withJobLock,
} from './lib/gpu.mjs'
import { findTemplate, listTemplates, render } from './lib/templates.mjs'

const COMFY = process.env.GPU_COMFY_URL ?? 'http://192.168.1.97:8188'
const APP = 'comfy'

const HELP = `gpu-comfy: run ComfyUI workflows on lilnas-gpu

  gpu-comfy templates [name]       list templates, or show one's parameters
  gpu-comfy run <template> [--set key=value ...] [options]
  gpu-comfy queue <workflow.json> [options]   run a raw API-format workflow
  gpu-comfy models                 model files ComfyUI can see, by folder
  gpu-comfy status                 box, ComfyUI and queue state
  gpu-comfy wake                   wake the box and wait for ComfyUI
  gpu-comfy free                   unload models and free VRAM

Options for run / queue:
  --set key=value   template parameter (repeat); key=@file reads the value from a file
  --timeout <sec>   give up waiting after this long (default 3600)
  --json            print one JSON object instead of text
  --no-wait         queue the prompt and print its id; do not wait or download
  --dry-run         print the workflow that would be queued; touch nothing

Outputs are copied to /storage/files/gpu/comfy/<date>/ and served at
https://files.lilnas.io/gpu/comfy/<date>/. Exit status: 0 done, 1 failed.`

function fail(message) {
  console.error(`gpu-comfy: ${message}`)
  process.exit(1)
}

const log = message => console.error(`gpu-comfy: ${message}`)

// ---- Arguments -------------------------------------------------------------

function parseArgs(argv) {
  const opts = { sets: {}, timeout: 3600, json: false, wait: true, dry: false }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value`)
      return argv[++i]
    }
    if (a === '--set') {
      const kv = next()
      const eq = kv.indexOf('=')
      if (eq < 1) fail(`--set expects key=value, got '${kv}'`)
      const key = kv.slice(0, eq)
      let value = kv.slice(eq + 1)
      if (value.startsWith('@'))
        value = readFileSync(value.slice(1), 'utf8').trimEnd()
      opts.sets[key] = value
    } else if (a === '--timeout') opts.timeout = Number(next())
    else if (a === '--json') opts.json = true
    else if (a === '--no-wait') opts.wait = false
    else if (a === '--dry-run') opts.dry = true
    else if (a === '--help' || a === '-h') {
      console.log(HELP)
      process.exit(0)
    } else if (a.startsWith('--')) fail(`unknown option ${a}`)
    else positional.push(a)
  }
  return { opts, positional }
}

// ---- Templates -------------------------------------------------------------

function loadTemplate(name) {
  const tpl = findTemplate(name)
  if (tpl) return tpl
  const names = listTemplates()
    .map(t => t.name)
    .join(', ')
  return fail(`no template '${name}' (have: ${names})`)
}

function describeParams(tpl) {
  return Object.entries(tpl.params).map(([key, p]) => {
    const dflt = p.required
      ? 'required'
      : p.default !== undefined
        ? `default ${JSON.stringify(p.default)}`
        : 'random'
    return `  ${key.padEnd(10)} ${p.type.padEnd(7)} ${p.description} (${dflt})`
  })
}

/** Turns --set strings into typed values; uploads images; fills defaults. */
async function resolveValues(tpl, sets, { upload }) {
  const unknown = Object.keys(sets).filter(k => !(k in tpl.params))
  if (unknown.length) {
    fail(
      `'${tpl.name}' has no parameter ${unknown.join(', ')}; valid: ${Object.keys(tpl.params).join(', ')}`,
    )
  }
  const values = {}
  for (const [key, p] of Object.entries(tpl.params)) {
    const raw = sets[key]
    if (raw === undefined) {
      if (p.required) fail(`'${tpl.name}' needs --set ${key}=...`)
      values[key] =
        p.type === 'seed' ? Math.floor(Math.random() * 2 ** 48) : p.default
      continue
    }
    if (p.type === 'int' || p.type === 'seed') {
      const n = Number(raw)
      if (!Number.isInteger(n)) fail(`${key} must be an integer, got '${raw}'`)
      values[key] = n
    } else if (p.type === 'float') {
      const n = Number(raw)
      if (Number.isNaN(n)) fail(`${key} must be a number, got '${raw}'`)
      values[key] = n
    } else if (p.type === 'image') {
      values[key] = upload ? await uploadImage(resolve(raw)) : basename(raw)
    } else values[key] = raw
  }
  return values
}

// ---- ComfyUI calls ---------------------------------------------------------

async function uploadImage(path) {
  const form = new FormData()
  form.append('image', new Blob([await readFile(path)]), basename(path))
  form.append('type', 'input')
  form.append('overwrite', 'true')
  const res = await fetchJson(`${COMFY}/upload/image`, {
    method: 'POST',
    body: form,
    timeoutMs: 60000,
  })
  return res.subfolder ? `${res.subfolder}/${res.name}` : res.name
}

async function queuePrompt(workflow, clientId) {
  const res = await fetch(`${COMFY}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    signal: AbortSignal.timeout(30000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const nodes = Object.values(body.node_errors ?? {}).flatMap(n =>
      (n.errors ?? []).map(e =>
        `${n.class_type}: ${e.message} ${e.extra_info?.input_name ?? ''}`.trim(),
      ),
    )
    fail(
      `ComfyUI rejected the workflow: ${body.error?.message ?? res.status}${nodes.length ? `\n  ${nodes.join('\n  ')}` : ''}`,
    )
  }
  return body.prompt_id
}

async function waitForPrompt(id, timeoutSec) {
  const start = Date.now()
  let lastBeat = start
  while (Date.now() - start < timeoutSec * 1000) {
    let entry
    try {
      entry = (await fetchJson(`${COMFY}/history/${id}`, { timeoutMs: 10000 }))[
        id
      ]
    } catch (err) {
      fail(
        `lost ComfyUI while waiting (${err.message}); prompt ${id} may still be queued`,
      )
    }
    const state = historyState(entry)
    if (state !== 'pending') return { entry, state }
    if (Date.now() - lastBeat > 15000) {
      lastBeat = Date.now()
      const q = await fetchJson(`${COMFY}/queue`, { timeoutMs: 5000 }).catch(
        () => null,
      )
      const running = q?.queue_running?.some(r => r[1] === id)
      log(
        `${running ? 'running' : 'queued'}... ${Math.round((Date.now() - start) / 1000)}s`,
      )
    }
    await sleep(2000)
  }
  return fail(
    `timed out after ${timeoutSec}s; prompt ${id} is still queued on ComfyUI`,
  )
}

function errorMessage(entry) {
  for (const [name, data] of entry?.status?.messages ?? []) {
    if (name === 'execution_error') {
      return `${data.node_type ?? 'node'} ${data.node_id ?? ''}: ${data.exception_message ?? 'failed'}`.trim()
    }
  }
  return 'ComfyUI reported an error'
}

async function runWorkflow(workflow, opts, extra = {}) {
  const clientId = `gpu-comfy-${randomUUID()}`
  await ensureAwake({ isReady: () => comfyUp(COMFY), timeoutMs: 240000, log })
  return withJobLock(
    APP,
    async () => {
      const id = await queuePrompt(workflow, clientId)
      log(`queued ${id}`)
      if (!opts.wait) return { promptId: id, ...extra }
      const { entry, state } = await waitForPrompt(id, opts.timeout)
      if (state === 'error') fail(errorMessage(entry))
      const when = historyTimestamp(entry)
      const dir = outputDir(APP, when)
      const files = []
      for (const f of outputFiles(entry)) {
        const { path } = await downloadOutput(COMFY, f, dir)
        files.push({ path, url: publicUrl(path) })
      }
      return { promptId: id, ...extra, files }
    },
    { log },
  )
}

function report(result, opts) {
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  if (!result.files) {
    console.log(`queued ${result.promptId}`)
    return
  }
  if (result.seed !== undefined) console.error(`seed ${result.seed}`)
  if (!result.files.length)
    console.error('gpu-comfy: finished but saved no output files')
  for (const f of result.files) console.log(f.path)
  for (const f of result.files) if (f.url) console.error(f.url)
}

// ---- Commands --------------------------------------------------------------

async function cmdRun(positional, opts) {
  const [name] = positional
  if (!name) fail('run needs a template name (see: gpu-comfy templates)')
  const tpl = loadTemplate(name)
  // An image parameter is uploaded while the values are resolved, so ComfyUI
  // has to be awake first.
  if (!opts.dry) {
    await ensureAwake({ isReady: () => comfyUp(COMFY), timeoutMs: 240000, log })
  }
  const values = await resolveValues(tpl, opts.sets, { upload: !opts.dry })
  const workflow = render(tpl.workflow, values)
  if (opts.dry) {
    console.log(JSON.stringify(workflow, null, 2))
    return
  }
  report(
    await runWorkflow(workflow, opts, {
      template: tpl.name,
      seed: values.seed,
    }),
    opts,
  )
}

async function cmdQueue(positional, opts) {
  const [file] = positional
  if (!file) fail('queue needs a workflow .json file in API format')
  const workflow = JSON.parse(readFileSync(file, 'utf8'))
  if (opts.dry) {
    console.log(JSON.stringify(workflow, null, 2))
    return
  }
  report(await runWorkflow(workflow, opts), opts)
}

function cmdTemplates(positional) {
  if (positional[0]) {
    const tpl = loadTemplate(positional[0])
    console.log(
      `${tpl.name}: ${tpl.description}\n${describeParams(tpl).join('\n')}`,
    )
    return
  }
  for (const tpl of listTemplates())
    console.log(`${tpl.name.padEnd(16)} ${tpl.description}`)
}

async function cmdStatus() {
  const box = await boxUp()
  const comfy = await comfyUp(COMFY)
  console.log(`box:     ${box ? 'up' : 'asleep or down'}`)
  console.log(`comfyui: ${comfy ? 'up' : 'not answering'}`)
  if (comfy) {
    const q = await fetchJson(`${COMFY}/queue`)
    console.log(
      `queue:   ${q.queue_running.length} running, ${q.queue_pending.length} pending`,
    )
    const s = await fetchJson(`${COMFY}/system_stats`)
    const d = s.devices?.[0]
    if (d)
      console.log(
        `vram:    ${((d.vram_total - d.vram_free) / 2 ** 30).toFixed(1)} / ${(d.vram_total / 2 ** 30).toFixed(1)} GiB used`,
      )
  }
}

async function cmdModels() {
  await ensureAwake({ isReady: () => comfyUp(COMFY), timeoutMs: 240000, log })
  for (const folder of [
    'checkpoints',
    'diffusion_models',
    'text_encoders',
    'vae',
    'loras',
  ]) {
    const files = await fetchJson(`${COMFY}/models/${folder}`).catch(() => [])
    console.log(`${folder}:`)
    for (const f of files) console.log(`  ${f}`)
  }
}

async function cmdFree() {
  await fetchJson(`${COMFY}/free`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unload_models: true, free_memory: true }),
  })
  console.log('asked ComfyUI to unload models and free memory')
}

const [command, ...rest] = process.argv.slice(2)
const { opts, positional } = parseArgs(rest)
switch (command) {
  case 'run':
    await cmdRun(positional, opts)
    break
  case 'queue':
    await cmdQueue(positional, opts)
    break
  case 'templates':
    cmdTemplates(positional)
    break
  case 'models':
    await cmdModels()
    break
  case 'status':
    await cmdStatus()
    break
  case 'wake':
    await ensureAwake({ isReady: () => comfyUp(COMFY), timeoutMs: 240000, log })
    console.log('lilnas-gpu and ComfyUI are up')
    break
  case 'free':
    await cmdFree()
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
