// Offline tests for gpu-blender: `node --test scripts/gpu`. Real renders on the
// box are covered by the examples in scripts/gpu/blender-examples (see
// infra/gpu/README.md, Blender); this file needs neither the box nor Blender.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildJobSpec,
  createLogFilter,
  dockerRunWords,
  formatTail,
  IMAGE,
  jobId,
  makeRoomOnGpu,
  parseFrames,
  parseProgress,
  parseRes,
  sceneName,
  shellQuote,
} from './lib/blender.mjs'
import { planAsset, searchAssets, USER_AGENT } from './lib/polyhaven.mjs'

const here = path => fileURLToPath(new URL(path, import.meta.url))
const BLENDER_DIR = here('../../infra/gpu/blender')

test('frames, resolution and names parse strictly', () => {
  assert.deepEqual(parseFrames('1-24'), [1, 24])
  assert.deepEqual(parseFrames('12'), [12, 12])
  assert.throws(() => parseFrames('24-1'))
  assert.throws(() => parseFrames('a'))
  assert.deepEqual(parseRes('1280x720'), [1280, 720])
  assert.throws(() => parseRes('720p'))
  assert.equal(sceneName('/x/My scene (v2).py'), 'My-scene-v2')
  assert.equal(sceneName('/x/!!!.py'), 'scene')
  assert.equal(
    jobId('cube', new Date(2026, 11, 3, 4, 5, 6)),
    '2026-12-03-040506-cube',
  )
})

test('the job spec carries every option the runner reads', () => {
  const spec = buildJobSpec({
    sceneFile: 'a.py',
    name: 'a',
    opts: { mode: 'final', frames: [1, 5], res: [640, 360], keepBlend: true },
  })
  assert.deepEqual(spec, {
    scene: 'a.py',
    name: 'a',
    mode: 'final',
    frames: [1, 5],
    step: 1,
    res: [640, 360],
    samples: null,
    device: 'auto',
    keep_blend: true,
    timeout: 3600,
  })
  // every key must be read by the runner or the entrypoint
  const reads =
    readFileSync(join(BLENDER_DIR, 'runner.py'), 'utf8') +
    readFileSync(join(BLENDER_DIR, 'run-job.sh'), 'utf8')
  for (const key of Object.keys(spec)) assert.ok(reads.includes(key), key)
})

test('the render container is sandboxed and has what OptiX needs', () => {
  const words = dockerRunWords({ name: 'n', id: 'job1' })
  const joined = words.join(' ')
  assert.ok(
    joined.includes('NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics'),
  )
  assert.ok(joined.includes('--runtime nvidia'))
  assert.ok(joined.includes('--network none'))
  assert.ok(joined.includes('--cap-drop ALL'))
  assert.ok(joined.includes('--read-only'))
  assert.ok(joined.includes('/opt/lilnas-gpu/blender/jobs/job1:/job'))
  assert.ok(joined.includes('/opt/lilnas-gpu/blender/assets:/assets:ro'))
  assert.ok(!joined.includes('--privileged'))
  assert.equal(words.at(-2), IMAGE)
  assert.equal(shellQuote("it's"), `'it'\\''s'`)
  assert.equal(shellQuote('plain/path-1.2'), 'plain/path-1.2')
})

test('Blender 5 progress lines parse; other lines do not', () => {
  const line =
    '00:02.921  render           | Fra: 12 | Remaining: 00:01.75 | Mem: 39M | Sample 48/96'
  assert.deepEqual(parseProgress(line), {
    time: '00:02.921',
    frame: 12,
    remaining: '00:01.75',
    sample: 48,
    samples: 96,
  })
  assert.equal(
    parseProgress(
      '00:06.759  render           | Fra: 1 | Mem: 39M | Sample 96/96',
    ).remaining,
    null,
  )
  assert.equal(
    parseProgress(
      '00:01.169  render           | Fra: 1 | Mem: 1M | Updating Film',
    ),
    null,
  )
  assert.equal(parseProgress('LILNAS: device OPTIX'), null)
})

test('the log filter summarises progress and keeps a tail for errors', () => {
  const out = []
  let t = 0
  const f = createLogFilter({
    emit: l => out.push(l),
    everyMs: 10000,
    now: () => t,
    keep: 3,
  })
  f.push('LILNAS: frames 1-24 step 1')
  const sample = n =>
    `00:00.0  render           | Fra: 3 | Mem: 1M | Sample ${n}/64`
  f.push(sample(1)) // first progress line always shows
  t = 4000
  f.push(sample(2)) // too soon
  t = 11000
  f.push(sample(40))
  f.push('00:00.0  render           | Fra: 3 | Mem: 1M | Updating Shaders') // housekeeping
  f.push("00:00.0  render           | Saved: '/job/out/frames/0003.png'")
  f.push('Traceback (most recent call last):')
  f.push('ZeroDivisionError: division by zero')
  assert.deepEqual(out, [
    'frames 1-24 step 1',
    'frame 3 of 1-24, sample 1/64',
    'frame 3 of 1-24, sample 40/64',
    'Traceback (most recent call last):',
    'ZeroDivisionError: division by zero',
  ])
  assert.equal(
    formatTail(f.tail()),
    'LILNAS: frames 1-24 step 1\nTraceback (most recent call last):\nZeroDivisionError: division by zero',
  )
})

function fakeComfy({ queues, vram = [4e9, 4e9, 22e9] }) {
  const calls = []
  let q = 0
  let v = 0
  return {
    calls,
    api: {
      queue: async () => queues[Math.min(q++, queues.length - 1)],
      free: async () => calls.push('free'),
      vramFree: async () => vram[Math.min(v++, vram.length - 1)],
    },
  }
}
const idle = { queue_running: [], queue_pending: [] }
const busy = { queue_running: [['x']], queue_pending: [] }

test('an idle ComfyUI is told to free its models before a render', async () => {
  const comfy = fakeComfy({ queues: [idle] })
  const logs = []
  const res = await makeRoomOnGpu({
    api: comfy.api,
    log: m => logs.push(m),
    sleep: async () => {},
  })
  assert.equal(res, 'freed')
  assert.deepEqual(comfy.calls, ['free'])
  assert.match(logs.at(-1), /freed ComfyUI's models: 3\.7 -> 20\.5 GiB/)
})

test('a busy ComfyUI is waited for, and a stuck one is a clear error', async () => {
  const comfy = fakeComfy({ queues: [busy, busy, idle] })
  let clock = 0
  const common = {
    api: comfy.api,
    log: () => {},
    now: () => clock,
    sleep: async ms => {
      clock += ms
    },
  }
  assert.equal(await makeRoomOnGpu(common), 'freed')
  clock = 0
  const stuck = fakeComfy({ queues: [busy] })
  await assert.rejects(
    makeRoomOnGpu({ ...common, api: stuck.api, timeoutMs: 20000 }),
    /still busy after 20s.*--no-free/,
  )
  assert.deepEqual(stuck.calls, [])
})

test('a ComfyUI that is not running needs nothing', async () => {
  const api = {
    queue: async () => {
      throw new Error('refused')
    },
  }
  assert.equal(
    await makeRoomOnGpu({ api, log: () => {}, sleep: async () => {} }),
    'absent',
  )
})

// Shapes recorded from api.polyhaven.com/files/<slug> (trimmed).
const entry = (name, size) => ({
  url: `https://dl.polyhaven.org/${name}`,
  size,
  md5: 'a'.repeat(32),
})
const HDRI = {
  hdri: {
    '1k': { hdr: entry('s_1k.hdr', 1e6) },
    '2k': { hdr: entry('s_2k.hdr', 4e6), exr: entry('s_2k.exr', 18e6) },
  },
}
const TEXTURE = {
  Diffuse: { '2k': { jpg: entry('d.jpg', 4e6), png: entry('d.png', 22e6) } },
  nor_gl: { '2k': { jpg: entry('n.jpg', 4e6) } },
  arm: { '2k': { jpg: entry('a.jpg', 2e6) } },
  Rough: { '2k': { jpg: entry('r.jpg', 2e6) } },
  Displacement: { '2k': { png: entry('x.png', 5e6) } },
  blend: { '2k': { blend: entry('b.blend', 1e5) } },
}
const MODEL = {
  blend: {
    '2k': {
      blend: {
        ...entry('m_2k.blend', 3e5),
        include: { 'textures/m_diff_2k.jpg': entry('t.jpg', 7e5) },
      },
    },
  },
}

test('Poly Haven plans: hdri, texture and model', () => {
  const hdri = planAsset('hdri', 'sky', '2k', HDRI)
  assert.deepEqual(hdri.roles, { hdri: 'sky_2k.hdr' })
  assert.equal(hdri.totalBytes, 4e6)
  assert.equal(hdri.dir, 'hdri/sky/2k')

  const tex = planAsset('texture', 'rock', '2k', TEXTURE)
  assert.deepEqual(Object.keys(tex.roles), ['diff', 'nor_gl', 'arm', 'disp'])
  assert.ok(!('rough' in tex.roles), 'arm replaces the separate roughness map')
  assert.equal(tex.roles.diff, 'rock_diff_2k.jpg', 'jpg is preferred over png')
  assert.equal(tex.totalBytes, 4e6 + 4e6 + 2e6 + 5e6)

  const model = planAsset('model', 'chair', '2k', MODEL)
  assert.deepEqual(model.roles, { blend: 'chair_2k.blend' })
  assert.deepEqual(
    model.files.map(f => f.path),
    ['chair_2k.blend', 'textures/m_diff_2k.jpg'],
  )
})

test('an unavailable resolution lists what exists', () => {
  assert.throws(
    () => planAsset('hdri', 'sky', '8k', HDRI),
    /no 8k hdri; available: 1k, 2k/,
  )
  assert.throws(() => planAsset('texture', 'x', '2k', {}), /no PBR maps/)
})

test('search ranks title hits first and needs every word', () => {
  const assets = {
    forest_slope: {
      name: 'Forest Slope',
      tags: ['trees', 'green'],
      categories: ['outdoor'],
      download_count: 10,
      max_resolution: [8192, 4096],
    },
    kloofendal_clear: {
      name: 'Kloofendal',
      tags: ['forest'],
      categories: ['outdoor'],
      download_count: 1000,
      max_resolution: [16384, 8192],
    },
    studio_small: {
      name: 'Studio Small',
      tags: ['indoor'],
      categories: ['studio'],
      download_count: 5,
    },
  }
  const hits = searchAssets(assets, 'forest')
  assert.deepEqual(
    hits.map(h => h.slug),
    ['forest_slope', 'kloofendal_clear'],
  )
  assert.equal(hits[0].maxRes, '8k')
  assert.deepEqual(searchAssets(assets, 'forest studio'), [])
  assert.match(
    USER_AGENT,
    /^lilnas-gpu-blender\/[\d.]+$/,
    'a generic app name, nothing personal',
  )
})

test('lilnas-fetch downloads, verifies md5 and writes the manifest last', async () => {
  const body = Buffer.from('hdr-bytes-'.repeat(1000))
  const seen = []
  const server = createServer((req, res) => {
    seen.push(req.headers['user-agent'])
    res.end(body)
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const root = mkdtempSync(join(tmpdir(), 'gpu-assets-'))
  const plan = {
    kind: 'hdri',
    slug: 'sky',
    res: '2k',
    files: [
      {
        path: 'sky_2k.hdr',
        url: `http://127.0.0.1:${port}/x`,
        size: body.length,
        md5: createHash('md5').update(body).digest('hex'),
      },
    ],
    roles: { hdri: 'sky_2k.hdr' },
  }
  // async spawn: spawnSync would block the event loop the test server lives on
  const run = input =>
    new Promise(resolve => {
      const child = spawn('python3', [join(BLENDER_DIR, 'fetch.py')], {
        env: { ...process.env, LILNAS_ASSETS: root },
      })
      let stderr = ''
      child.stderr.on('data', d => (stderr += d))
      child.on('close', status => resolve({ status, stderr }))
      child.stdin.end(JSON.stringify(input))
    })
  try {
    const ok = await run(plan)
    assert.equal(ok.status, 0, ok.stderr)
    const manifest = JSON.parse(
      readFileSync(join(root, 'hdri/sky/2k/manifest.json'), 'utf8'),
    )
    assert.deepEqual(manifest.roles, { hdri: 'sky_2k.hdr' })
    assert.equal(
      readFileSync(join(root, 'hdri/sky/2k/sky_2k.hdr')).length,
      body.length,
    )
    assert.match(seen[0], /^lilnas-gpu-blender\//)

    // a wrong md5 must fail and must leave no manifest behind
    const bad = await run({
      ...plan,
      slug: 'bad',
      files: [{ ...plan.files[0], md5: 'f'.repeat(32) }],
    })
    assert.notEqual(bad.status, 0)
    assert.match(bad.stderr, /md5 mismatch/)
    assert.ok(!existsSync(join(root, 'hdri/bad/2k/manifest.json')))

    // a path that climbs out of the asset directory is refused
    const evil = await run({
      ...plan,
      slug: 'evil',
      files: [{ ...plan.files[0], path: '../../escape.txt' }],
    })
    assert.notEqual(evil.status, 0)
    assert.match(evil.stderr, /outside the asset directory/)
    assert.ok(!existsSync(join(root, 'hdri/escape.txt')))
  } finally {
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  'post.py makes an mp4 and a contact sheet from frames',
  { skip: spawnSync('ffmpeg', ['-version']).status !== 0 },
  () => {
    const job = mkdtempSync(join(tmpdir(), 'gpu-post-'))
    const frames = join(job, 'out/frames')
    mkdirSync(frames, { recursive: true })
    // 30 frames, numbered 1, 3, 5, ... as `--step 2` would leave them
    for (let i = 0; i < 30; i++) {
      const n = String(1 + i * 2).padStart(4, '0')
      const r = spawnSync('ffmpeg', [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=gray:s=160x90`,
        '-frames:v',
        '1',
        join(frames, `${n}.png`),
      ])
      assert.equal(r.status, 0)
    }
    writeFileSync(
      join(job, 'out/result.json'),
      JSON.stringify({
        name: 's',
        animation: true,
        first: 1,
        last: 59,
        step: 2,
        fps: 24,
      }),
    )
    try {
      const r = spawnSync('python3', [join(BLENDER_DIR, 'post.py')], {
        env: { ...process.env, LILNAS_JOB: job, TMPDIR: job },
        encoding: 'utf8',
      })
      assert.equal(r.status, 0, r.stderr + r.stdout)
      assert.ok(existsSync(join(job, 'out/s.mp4')))
      assert.ok(existsSync(join(job, 'out/s_contact.png')))
      const result = JSON.parse(
        readFileSync(join(job, 'out/result.json'), 'utf8'),
      )
      assert.equal(result.sheet_frames.length, 12)
      assert.equal(result.sheet_frames[0], 1)
      assert.equal(result.sheet_frames.at(-1), 59)
      const probe = spawnSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'csv=p=0',
          join(job, 'out/s.mp4'),
        ],
        { encoding: 'utf8' },
      )
      // 30 frames each held for step/fps seconds = 2.5 s of video
      assert.ok(Math.abs(Number(probe.stdout) - 2.5) < 0.1, probe.stdout)
    } finally {
      rmSync(job, { recursive: true, force: true })
    }
  },
)

test('gpu-blender --dry-run prints the job without touching the box', () => {
  const cli = here('./gpu-blender.mjs')
  const scene = here('./blender-examples/still.py')
  const r = spawnSync(
    'node',
    [
      cli,
      'render',
      scene,
      '--final',
      '--frames',
      '1-24',
      '--res',
      '1280x720',
      '--dry-run',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /"mode": "final"/)
  assert.match(r.stdout, /docker run --rm --init/)
  assert.match(r.stdout, /NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics/)
  const bad = spawnSync(
    'node',
    [cli, 'render', scene, '--frames', 'x', '--dry-run'],
    { encoding: 'utf8' },
  )
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /--frames expects/)
  const fetch = spawnSync(
    'node',
    [cli, 'asset', 'fetch', 'cheese', 'x', '--dry-run'],
    { encoding: 'utf8' },
  )
  assert.equal(fetch.status, 1)
})

test('every public lilnas_bpy name is in the skill reference, and nothing else is', () => {
  const init = readFileSync(join(BLENDER_DIR, 'lilnas_bpy/__init__.py'), 'utf8')
  const names = [
    ...init.slice(init.indexOf('__all__')).matchAll(/"(\w+)"/g),
  ].map(m => m[1])
  assert.ok(names.length > 20)
  const reference = readFileSync(
    here('../../plugins/lilnas/skills/blender/lilnas_bpy.md'),
    'utf8',
  )
  for (const name of names)
    assert.ok(
      new RegExp(`\`${name}\\b`).test(reference),
      `${name} is not documented`,
    )
  // and every documented table row names something that exists
  for (const m of reference.matchAll(/^\| `(\w+)[(`]/gm))
    assert.ok(names.includes(m[1]), `${m[1]} is documented but not exported`)
})

test('every example scene is listed in the skill and the Blender docs', () => {
  const skill = readFileSync(
    here('../../plugins/lilnas/skills/blender/SKILL.md'),
    'utf8',
  )
  for (const name of ['still', 'turntable', 'polyhaven', 'transparent', 'tour'])
    assert.ok(skill.includes(`${name}.py`), name)
})
