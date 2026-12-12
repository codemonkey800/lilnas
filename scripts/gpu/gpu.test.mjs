// Offline tests for the gpu-comfy templates and helpers: `node --test scripts/gpu`.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  historyState,
  historyTimestamp,
  outputFiles,
} from '../../infra/comfy/comfy-api.mjs'
import { listTemplates, render } from './lib/templates.mjs'

const JOB_LOCK = fileURLToPath(
  new URL('../../infra/gpu/job-lock.sh', import.meta.url),
)

test('every template is a well-formed API-format graph', () => {
  const templates = listTemplates()
  assert.ok(templates.length >= 6)
  for (const tpl of templates) {
    assert.ok(tpl.name && tpl.description, `${tpl.name}: name and description`)
    const ids = new Set(Object.keys(tpl.workflow))
    const used = new Set()
    for (const [id, node] of Object.entries(tpl.workflow)) {
      assert.ok(node.class_type, `${tpl.name}/${id}: class_type`)
      const walk = v => {
        if (typeof v === 'string') {
          for (const m of v.matchAll(/\{\{(\w+)\}\}/g)) used.add(m[1])
        } else if (
          Array.isArray(v) &&
          v.length === 2 &&
          typeof v[0] === 'string' &&
          Number.isInteger(v[1])
        ) {
          assert.ok(
            ids.has(v[0]),
            `${tpl.name}/${id}: link to missing node ${v[0]}`,
          )
        } else if (v && typeof v === 'object') Object.values(v).forEach(walk)
      }
      walk(node.inputs)
    }
    for (const key of used) {
      assert.ok(key in tpl.params, `${tpl.name}: {{${key}}} has no param`)
    }
    for (const [key, p] of Object.entries(tpl.params)) {
      assert.ok(used.has(key), `${tpl.name}: param ${key} is never used`)
      assert.ok(['string', 'int', 'float', 'seed', 'image'].includes(p.type))
      assert.ok(
        p.required || p.type === 'seed' || p.default !== undefined,
        `${tpl.name}: ${key} has no default`,
      )
    }
  }
})

test('render keeps the type of a whole-string placeholder', () => {
  const out = render(
    { a: '{{n}}', b: 'x-{{n}}-y', c: ['1', 0], d: { e: '{{s}}' } },
    { n: 7, s: 'hi' },
  )
  assert.deepEqual(out, { a: 7, b: 'x-7-y', c: ['1', 0], d: { e: 'hi' } })
})

test('outputFiles lists saved files and skips previews', () => {
  const entry = {
    outputs: {
      9: {
        images: [
          { filename: 'a.png', subfolder: '', type: 'output' },
          { filename: 'p.png', subfolder: '', type: 'temp' },
        ],
      },
      12: {
        images: [{ filename: 'v.mp4', subfolder: 'video', type: 'output' }],
        animated: [true],
      },
    },
  }
  assert.deepEqual(
    outputFiles(entry).map(f => `${f.subfolder}/${f.filename}`),
    ['/a.png', 'video/v.mp4'],
  )
})

test('historyState and historyTimestamp', () => {
  assert.equal(historyState(undefined), 'pending')
  assert.equal(historyState({ status: {} }), 'pending')
  assert.equal(
    historyState({ status: { status_str: 'success', completed: true } }),
    'success',
  )
  assert.equal(
    historyState({ status: { status_str: 'error', completed: false } }),
    'error',
  )
  assert.equal(
    historyTimestamp(
      { status: { messages: [['execution_start', { timestamp: 42 }]] } },
      1,
    ),
    42,
  )
  assert.equal(historyTimestamp({}, 1), 1)
})

function lockList(dir) {
  const res = spawnSync(JOB_LOCK, ['list'], {
    env: { ...process.env, JOB_LOCK_DIR: dir },
    encoding: 'utf8',
  })
  return res.stdout.trim().split('\n').filter(Boolean)
}

test('job-lock: run holds a lock for the command and passes its status on', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-jobs-'))
  try {
    const env = { ...process.env, JOB_LOCK_DIR: dir }
    const res = spawnSync(
      JOB_LOCK,
      [
        'run',
        'unit',
        '--',
        'bash',
        '-c',
        `JOB_LOCK_DIR=${dir} ${JOB_LOCK} list; exit 3`,
      ],
      { env, encoding: 'utf8' },
    )
    assert.equal(res.status, 3)
    assert.match(res.stdout, /unit\.\d+ \d+/)
    assert.deepEqual(lockList(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('job-lock: hold lasts until stdin closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-jobs-'))
  try {
    const child = spawn(JOB_LOCK, ['hold', 'unit'], {
      env: { ...process.env, JOB_LOCK_DIR: dir },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    await new Promise(resolve => child.stdout.once('data', resolve))
    assert.equal(lockList(dir).length, 1)
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.stdin.end()
    await exited
    assert.deepEqual(lockList(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('job-lock: a lock of a dead pid is not listed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-jobs-'))
  try {
    spawnSync('bash', ['-c', `echo 99999999 > ${dir}/stale.99999999`])
    assert.deepEqual(lockList(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
