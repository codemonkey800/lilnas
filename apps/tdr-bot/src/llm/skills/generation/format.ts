import { TASK_TYPES, TaskType } from 'src/generation/generation.types'
import { formatUsd } from 'src/generation/money'

/** Discord's limit is 2000; stay under it with room for a mention. */
export const MAX_REPLY_CHARS = 1900

/** Up to this many models are listed one by one; more are grouped. */
export const MAX_MODEL_LINES = 15

/** Closest families named when nothing matches. */
const MAX_CLOSEST = 5

/** The part of a catalog model the listings read. */
export interface ListedModel {
  name: string
  family: string
  costUsd: number
  dynamicPricing: boolean
  taskType: TaskType
}

export interface FamilySummary {
  family: string
  count: number
  fromUsd: number
}

export const CATALOG_UNAVAILABLE_TEXT =
  "sorry, i couldn't load the model list from muapi right now. try again in a bit."

export const taskTypeLabel = (taskType: TaskType) => taskType.replace(/-/g, ' ')

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? '' : 's'}`

const normalise = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

const byPriceThenName = (a: ListedModel, b: ListedModel) =>
  a.costUsd - b.costUsd || a.name.localeCompare(b.name)

/** Makes user text safe to echo: no mentions, markup or line breaks. */
export function cleanForReply(text: string): string {
  return text
    .replace(/[`@<>*_~|\\\n\r]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
}

/** The price as shown: "from $X" when MuAPI prices the model by its settings. */
export const formatPrice = (model: ListedModel) =>
  `${model.dynamicPricing ? 'from ' : ''}${formatUsd(model.costUsd)}`

/**
 * `head` + as many `items` as fit + `tail`, under {@link MAX_REPLY_CHARS};
 * items that do not fit are replaced by `more(hidden)`.
 */
function fit(
  head: string,
  items: string[],
  separator: string,
  more: (hidden: number) => string,
  tail: string,
): string {
  for (let shown = items.length; shown >= 0; shown--) {
    const hidden = items.length - shown
    const text = `${head}${items.slice(0, shown).join(separator)}${hidden > 0 ? more(hidden) : ''}${tail}`
    if (text.length <= MAX_REPLY_CHARS) return text
  }

  return `${head}${tail}`.slice(0, MAX_REPLY_CHARS)
}

/** Counts and lowest prices per family, cheapest first. */
export function summariseFamilies(models: ListedModel[]): FamilySummary[] {
  const byFamily = new Map<string, FamilySummary>()

  for (const model of models) {
    const entry = byFamily.get(model.family)

    if (entry) {
      entry.count += 1
      entry.fromUsd = Math.min(entry.fromUsd, model.costUsd)
    } else {
      byFamily.set(model.family, {
        family: model.family,
        count: 1,
        fromUsd: model.costUsd,
      })
    }
  }

  return [...byFamily.values()].sort(
    (a, b) => a.fromUsd - b.fromUsd || a.family.localeCompare(b.family),
  )
}

/** No task type and no narrowing: one line per task type. */
export function formatOverview(models: ListedModel[], query?: string): string {
  const lines = TASK_TYPES.flatMap(taskType => {
    const ofType = models.filter(model => model.taskType === taskType)
    if (ofType.length === 0) return []

    const lowest = Math.min(...ofType.map(model => model.costUsd))
    return [
      `- ${taskTypeLabel(taskType)}: ${plural(ofType.length, 'model')}, from ${formatUsd(lowest)}`,
    ]
  })

  const head = query
    ? `${plural(models.length, 'model')} match "${cleanForReply(query)}", across these kinds:\n`
    : 'i can make images and videos with these kinds of models:\n'

  return fit(
    head,
    lines,
    '\n',
    () => '',
    '\n\nask for a kind ("video edit models") or a name ("flux") and i\'ll list them.',
  )
}

/** A task type with too many models to list: its families. */
export function formatFamilies(
  models: ListedModel[],
  taskType: TaskType | null,
  query?: string,
): string {
  const families = summariseFamilies(models).map(
    entry =>
      `${entry.family} (${entry.count}, from ${formatUsd(entry.fromUsd)})`,
  )
  const noun = taskType ? `${taskTypeLabel(taskType)} model` : 'model'
  const narrowed = query ? ` matching "${cleanForReply(query)}"` : ''

  return fit(
    `${plural(models.length, noun)}${narrowed}, by family, cheapest first:\n`,
    families,
    ', ',
    hidden => `, and ${hidden} more`,
    '\n\nask for a family to see its models.',
  )
}

/** Few enough models to list one by one, cheapest first. */
export function formatModels(
  models: ListedModel[],
  taskType: TaskType | null,
  query?: string,
): string {
  const lines = [...models].sort(byPriceThenName).map(model => {
    const kind = taskType ? '' : ` (${taskTypeLabel(model.taskType)})`
    return `- \`${model.name}\`${kind} — ${formatPrice(model)}`
  })
  const what = taskType ? `${taskTypeLabel(taskType)} models` : 'models'
  const narrowed = query ? ` matching "${cleanForReply(query)}"` : ''
  const head = `${what}${narrowed}:\n`

  return fit(head, lines, '\n', hidden => `\n…and ${hidden} more`, '')
}

/** Bigram overlap between two strings, 0 to 1. */
function similarity(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0
  if (a.includes(b) || b.includes(a)) return 1

  const bigrams = (text: string) => {
    const counts = new Map<string, number>()
    for (let i = 0; i < text.length - 1; i++) {
      const pair = text.slice(i, i + 2)
      counts.set(pair, (counts.get(pair) ?? 0) + 1)
    }
    return counts
  }

  const left = bigrams(a)
  const right = bigrams(b)
  let shared = 0
  for (const [pair, n] of left) shared += Math.min(n, right.get(pair) ?? 0)

  return (2 * shared) / (a.length - 1 + (b.length - 1))
}

/** The families whose names look most like `query`; the biggest when none do. */
export function closestFamilies(
  families: FamilySummary[],
  query: string,
): FamilySummary[] {
  const target = normalise(query)
  const scored = families
    .map(entry => ({
      entry,
      score: similarity(normalise(entry.family), target),
    }))
    .filter(item => item.score > 0.3)
    .sort((a, b) => b.score - a.score || b.entry.count - a.entry.count)

  const pool =
    scored.length > 0
      ? scored.map(item => item.entry)
      : [...families].sort(
          (a, b) => b.count - a.count || a.family.localeCompare(b.family),
        )

  return pool.slice(0, MAX_CLOSEST)
}

/** Nothing matched: say so and name the closest families. */
export function formatNoMatch(
  taskType: TaskType | null,
  query: string | null,
  closest: FamilySummary[],
): string {
  const what = taskType ? `${taskTypeLabel(taskType)} models` : 'models'
  const narrowed = query ? ` matching "${cleanForReply(query)}"` : ''
  const names = closest.map(entry => entry.family).join(', ')

  return closest.length > 0
    ? `i couldn't find any ${what}${narrowed}. the closest families are ${names}. ask for one by name and i'll list its models.`
    : `i couldn't find any ${what}${narrowed}.`
}
