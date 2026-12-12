// Workflow templates for gpu-comfy: JSON files in ../comfy-templates/ holding
// { name, description, params, workflow }. `workflow` is an API-format ComfyUI
// graph; a string that is exactly "{{key}}" is replaced by the value of param
// `key` with its type kept, and "{{key}}" inside a longer string is replaced
// by its text.

import { readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const TEMPLATE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'comfy-templates',
)

export function listTemplates(dir = TEMPLATE_DIR) {
  return readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')))
}

/** The template called `name` (with or without .json), or null. */
export function findTemplate(name, dir = TEMPLATE_DIR) {
  try {
    return JSON.parse(
      readFileSync(join(dir, `${basename(name, '.json')}.json`), 'utf8'),
    )
  } catch {
    return null
  }
}

export function render(node, values) {
  if (typeof node === 'string') {
    const whole = node.match(/^\{\{(\w+)\}\}$/)
    if (whole) return values[whole[1]]
    return node.replace(/\{\{(\w+)\}\}/g, (_, k) => String(values[k]))
  }
  if (Array.isArray(node)) return node.map(n => render(n, values))
  if (node && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => [k, render(v, values)]),
    )
  }
  return node
}
