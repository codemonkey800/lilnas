import {
  isSpecialJob,
  ModelJob,
  SpecialJob,
} from 'src/generation/catalog/job-labels'
import { familyOf } from 'src/generation/catalog/model-match'
import type { JobStatus } from 'src/generation/generation.types'
import { TASK_TYPES, TaskType } from 'src/generation/generation.types'
import type { GenerationJob } from 'src/generation/jobs/generation-jobs.repository'
import { formatUsd, roundUsd } from 'src/generation/money'

/** Discord's limit is 2000; stay under it with room for a mention. */
export const MAX_REPLY_CHARS = 1900

/** Families named when a query looks like some of them. */
const MAX_CLOSEST = 5

/** The part of a catalog model the listings read. */
export interface ListedModel {
  name: string
  costUsd: number
  dynamicPricing: boolean
  taskType: TaskType
  job?: ModelJob | null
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

/** Longest slice of the user's message a reply is given to react to. */
export const REPLY_USER_TEXT_CHARS = 300

/** Makes user text safe to echo: no mentions, markup or line breaks. */
export function cleanForReply(text: string, max = 40): string {
  return text
    .replace(/[`@<>*_~|\\\n\r]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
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

/**
 * A list reply: fixed `head` and `tail` text, and a Markdown bullet list built
 * in code. The reply is voiced by writing a new lead-in and closing line around
 * the same `items`; the list itself is never written by the model.
 */
export interface Listing {
  head: string
  /** One Markdown list line per entry, in the order shown. */
  items: string[]
  tail: string
  /** A line code always puts above the list, after a voiced lead-in too. */
  keep?: string
  /** A line code always puts below the list. */
  note?: string
  /** What the list is, for the model that voices the lead-in and closing line. */
  facts: string
}

/** Longest lead-in or closing line a voiced listing may carry. */
const MAX_FRAME_CHARS = 300

const moreItems = (hidden: number) => `\n- …and ${hidden} more`

const frame = (
  { items, keep, note }: Listing,
  head: string,
  tail: string,
): [string, string[], string] => [
  `${[head, keep].filter(Boolean).join('\n')}\n`,
  items,
  `${note ? `\n\n${note}` : ''}${tail ? `\n\n${tail}` : ''}`,
]

const whole = ([head, items, tail]: [string, string[], string]) =>
  `${head}${items.join('\n')}${tail}`

/** Whether every entry fits in one reply. */
export const fitsWhole = (listing: Listing) =>
  whole(frame(listing, listing.head, listing.tail)).length <= MAX_REPLY_CHARS

/** The listing as fixed text, cut with "…and N more" when too long. */
export function renderListing(listing: Listing): string {
  const lines = [listing.keep, listing.head].filter(Boolean).join('\n')
  const [head, items, tail] = frame(
    { ...listing, keep: undefined },
    lines,
    listing.tail,
  )
  return fit(head, items, '\n', moreItems, tail)
}

/**
 * The listing under a voiced lead-in and closing line; blank ones keep the
 * fixed text. Where they would push entries out, they go and the list stays.
 */
export function renderVoicedListing(
  listing: Listing,
  intro: string,
  outro: string,
): string {
  const head = intro.trim().slice(0, MAX_FRAME_CHARS) || listing.head
  const tail = outro.trim().slice(0, MAX_FRAME_CHARS) || listing.tail
  const voiced = (lead: string, close: string) => {
    const [top, items, bottom] = frame(listing, lead, close)
    return [`${top}\n`, items, bottom] as [string, string[], string]
  }

  const wide = [voiced(head, tail), voiced(head, '')].find(
    parts => whole(parts).length <= MAX_REPLY_CHARS,
  )
  if (wide) return whole(wide)
  if (fitsWhole(listing)) return renderListing(listing)

  const [top, items, bottom] = voiced(head, tail)
  return fit(top, items, '\n', moreItems, bottom)
}

/** User text, marked as data for the model that voices a reply. */
export const userText = (text: string) =>
  `<user_text>${cleanForReply(text)}</user_text>`

/** The user's whole message, cleaned the same way but longer, as data for the reply. */
export const longUserText = (text: string) =>
  `<user_text>${cleanForReply(text, REPLY_USER_TEXT_CHARS)}</user_text>`

/** Counts and lowest prices per family, cheapest first. */
export function summariseFamilies(models: ListedModel[]): FamilySummary[] {
  const byFamily = new Map<string, FamilySummary>()

  for (const model of models) {
    const family = familyOf(model.name)
    const entry = byFamily.get(family)

    if (entry) {
      entry.count += 1
      entry.fromUsd = Math.min(entry.fromUsd, model.costUsd)
    } else {
      byFamily.set(family, {
        family,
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
export function listOverview(models: ListedModel[], query?: string): Listing {
  const items = TASK_TYPES.flatMap(taskType => {
    const ofType = models.filter(model => model.taskType === taskType)
    if (ofType.length === 0) return []

    const lowest = Math.min(...ofType.map(model => model.costUsd))
    return [
      `- **${taskTypeLabel(taskType)}**: ${plural(ofType.length, 'model')}, from ${formatUsd(lowest)}`,
    ]
  })

  const head = query
    ? `${plural(models.length, 'model')} match "${cleanForReply(query)}", across these kinds:`
    : 'i can make images and videos with these kinds of models:'
  const tail = `ask for a kind ("video edit models") or a name ("flux") and i'll list them.${query ? '' : ' i also have models for special jobs like upscaling, extending a video or swapping a face, just ask.'}`

  return {
    head,
    items,
    tail,
    facts: `The user asked what image and video models exist${query ? `, narrowed to ${userText(query)}` : ''}. There are ${plural(models.length, 'model')}. The list shows each kind of model with its count and lowest price. After it, tell them to ask for a kind ("video edit models") or a name ("flux") to see more.${query ? '' : ' There are also models for special jobs such as upscaling, extending a video or swapping a face, which they can ask for.'}`,
  }
}

export const formatOverview = (models: ListedModel[], query?: string) =>
  renderListing(listOverview(models, query))

/** What a listing is of, and which of it to say was left out. */
export interface ListingScope {
  taskType: TaskType | null
  specialJob?: SpecialJob | null
  query?: string
  /** Spicy, intl, vip and fixed-resolution versions left out. */
  hidden?: number
}

const scopeNoun = ({ taskType, specialJob }: ListingScope) =>
  specialJob
    ? `${specialJob.replace(/-/g, ' ')} model`
    : taskType
      ? `${taskTypeLabel(taskType)} model`
      : 'model'

const hiddenNote = (hidden = 0) =>
  hidden > 0
    ? `${hidden} more ${hidden === 1 ? 'is a' : 'are'} spicy, intl, vip or fixed-resolution version${hidden === 1 ? '' : 's'}. name one of those to see them.`
    : undefined

/** Too many models to list in one reply: their families. */
export function listFamilies(
  models: ListedModel[],
  scope: ListingScope,
): Listing {
  const families = summariseFamilies(models)
  const items = families.map(
    entry =>
      `- **${entry.family}**: ${plural(entry.count, 'model')}, from ${formatUsd(entry.fromUsd)}`,
  )
  const noun = scopeNoun(scope)
  const { query } = scope
  const narrowed = query ? ` matching "${cleanForReply(query)}"` : ''

  return {
    head: `${plural(models.length, noun)}${narrowed}, by family, cheapest first:`,
    items,
    tail: 'ask for a family to see its models.',
    note: hiddenNote(scope.hidden),
    facts: `The user asked for ${noun}s${query ? ` matching ${userText(query)}` : ''}. There are ${plural(models.length, noun)} in ${plural(families.length, 'family')}, too many to list one by one. The list shows each family with its model count and lowest price, cheapest first. After it, tell them to ask for a family to see its models.`,
  }
}

export const formatFamilies = (models: ListedModel[], scope: ListingScope) =>
  renderListing(listFamilies(models, scope))

/** Few enough models to list one by one, cheapest first. */
export function listModels(
  models: ListedModel[],
  scope: ListingScope,
): Listing {
  const { query } = scope
  const kindOf = (model: ListedModel) =>
    model.job && isSpecialJob(model.job)
      ? model.job.replace(/-/g, ' ')
      : taskTypeLabel(model.taskType)
  const asked = scope.specialJob ?? scope.taskType
  const items = [...models].sort(byPriceThenName).map(model => {
    const kind =
      asked && (model.job ?? asked) === asked ? '' : ` (${kindOf(model)})`
    return `- **${model.name}**${kind}: ${formatPrice(model)}`
  })
  const what = `${scopeNoun(scope)}s`
  const narrowed = query ? ` matching "${cleanForReply(query)}"` : ''

  return {
    head: `${what}${narrowed}:`,
    items,
    tail: '',
    note: hiddenNote(scope.hidden),
    facts: `The user asked for ${what}${query ? ` matching ${userText(query)}` : ''}. There are ${plural(models.length, 'model')}. The list shows each one with its price, cheapest first ("from" means the price depends on the settings).`,
  }
}

export const formatModels = (models: ListedModel[], scope: ListingScope) =>
  renderListing(listModels(models, scope))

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

/** The families whose names look like `query`, or all of them when none do. */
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

  return scored.length > 0
    ? scored.slice(0, MAX_CLOSEST).map(item => item.entry)
    : [...families]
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
    ? `i couldn't find any ${what}${narrowed}. try one of these families: ${names}. ask for one by name and i'll list its models.`
    : `i couldn't find any ${what}${narrowed}.`
}

/** The facts behind {@link formatNoMatch}, for the model that voices it. */
export function noMatchFacts(
  taskType: TaskType | null,
  query: string | null,
  closest: FamilySummary[],
): string {
  const what = taskType ? `${taskTypeLabel(taskType)} models` : 'models'
  const narrowed = query ? ` matching ${userText(query)}` : ''
  const names = closest.map(entry => entry.family).join(', ')

  return closest.length > 0
    ? `No ${what}${narrowed} were found. Families to try instead: ${names}. Tell them to ask for one by name to see its models.`
    : `No ${what}${narrowed} were found.`
}

// ── making things ───────────────────────────────────────────────────────────

export const NOTHING_WAITING_TEXT =
  "there's nothing waiting for a yes right now."

/** For a request about a picture or video when none was given. */
export const MISSING_MEDIA_TEXT = (kind: 'image' | 'video') =>
  `i don't have the ${kind} to work from, so i didn't make anything. attach it, link it or reply to the message that has it, and ask again.`

/** For a video between two pictures when there are not two. */
export const MISSING_FRAME_TEXT =
  "i need two pictures for that, the first frame and the last frame, so i didn't make anything. attach both and ask again."

// ── balance ─────────────────────────────────────────────────────────────────

export const BALANCE_NOT_ALLOWED_TEXT =
  'only people who can generate images and videos can see the muapi balance.'

export const BALANCE_UNAVAILABLE_TEXT =
  "i couldn't read the muapi balance right now. try again in a bit."

export const formatBalance = (balanceUsd: number) =>
  `there's ${formatUsd(balanceUsd)} left on the muapi account.`

export const NO_JOBS_TEXT = "you haven't made anything in this channel yet."

export const CANCELLED_TEXT = 'ok, cancelled. nothing was charged.'

/** A cancel that came after a step had gone to MuAPI, which bills it anyway. */
export const CANCELLED_AFTER_SEND_TEXT =
  'ok, i cancelled what i could. anything already sent to MuAPI may still be charged.'

export const NOT_CANCELLABLE_TEXT =
  "that one can't be cancelled any more. it may have already finished."

export const NO_MODELS_TEXT =
  "i couldn't find a model for that right now. try again in a bit."

export const GIVE_UP_TEXT = (model: string) =>
  `i couldn't work out valid settings for ${model} from that. try rewording it, or ask for a different model.`

export const DETAILS_UNAVAILABLE_TEXT = (model: string) =>
  `i couldn't load the details for ${model}. try again in a bit.`

const numberedItems = (models: ListedModel[]) =>
  models.map(
    (model, index) => `${index + 1}. **${model.name}**: ${formatPrice(model)}`,
  )

/** "which one?" over the models a name could mean. */
export function listAmbiguous(candidates: ListedModel[]): Listing {
  return {
    head: 'which one?',
    items: numberedItems(candidates),
    tail: '',
    facts: `The user named a model that could mean several, and each of these can do what they asked. The list numbers all of them with their prices. Ask which one they mean; they can reply with its number or its name.`,
  }
}

/** What a request would do, as "no veo model can …". */
export const requestVerb = (
  taskType: TaskType,
  specialJob?: SpecialJob | null,
) =>
  specialJob
    ? `do that (${specialJob.replace(/-/g, ' ')})`
    : {
        'text-to-image': 'make an image from text',
        'image-to-image': 'edit an image',
        'text-to-video': 'make a video from text',
        'image-to-video': 'animate an image like that',
        'video-to-video': 'edit a video like that',
      }[taskType]

/** No model by that name does the job: why, and the families that have one. */
export function formatNoFit(
  why: string,
  others: ListedModel[],
  query: string,
): string {
  const families = closestFamilies(summariseFamilies(others), query)
  return families.length > 0
    ? `${why} these families can: ${families.map(entry => entry.family).join(', ')}. ask again with one of those.`
    : why
}

export const MODEL_GONE_TEXT = (name: string) =>
  `i couldn't find a model called "${cleanForReply(name)}".`

export const formatSubmitted = (model: string, costUsd: number | null) =>
  `on it: ${model}${costUsd === null ? '' : `, about ${formatUsd(costUsd)}`}. i'll post it here when it's done.`

export const formatNeedsConfirmation = (
  model: string,
  costUsd: number,
  note?: string,
) =>
  `that'll cost about ${formatUsd(costUsd)} with ${model}.${note ? ` ${note}` : ''} reply **yes** to run it or **no** to cancel.`

export const PREPARING_TEXT =
  "fetching the video from that link first, i'll come back with the price."

// ── chains ──────────────────────────────────────────────────────────────────

const chainTotal = (chain: GenerationJob[]) =>
  roundUsd(chain.reduce((sum, job) => sum + (job.estimatedCostUsd ?? 0), 0))

const stepPrice = (job: GenerationJob) =>
  `about ${formatUsd(job.estimatedCostUsd ?? 0)}`

/** "step 1 with flux (about $0.01), step 2 with wan (about $0.20)". */
const chainLine = (chain: GenerationJob[]) =>
  chain
    .map(
      (job, index) => `step ${index + 1} with ${job.model} (${stepPrice(job)})`,
    )
    .join(', ')

const chainItems = (chain: GenerationJob[]) =>
  chain.map(
    (job, index) =>
      `${index + 1}. **${job.model}** (${taskTypeLabel(job.taskType)}): ${stepPrice(job)}`,
  )

export const formatChainSubmitted = (chain: GenerationJob[]) =>
  `on it: ${chainLine(chain)}, about ${formatUsd(chainTotal(chain))} in total. i'll post each step as it finishes.`

export const formatChainNeedsConfirmation = (
  chain: GenerationJob[],
  costUsd: number,
  note?: string,
) =>
  `that'll cost about ${formatUsd(costUsd)} in total: ${chainLine(chain)}.${note ? ` ${note}` : ''} reply **yes** to run them all or **no** to cancel.`

/** A started chain: its steps, with the total added by code. */
export function listChainSubmitted(chain: GenerationJob[]): Listing {
  return {
    head: 'the steps:',
    keep: `on it: ${chain.length} steps, about ${formatUsd(chainTotal(chain))} in total. i'll post each one as it finishes.`,
    items: chainItems(chain),
    tail: '',
    facts: `The user's request runs as ${chain.length} steps, one after another, and has been started. The list names each step with its model and price. The total, and that each step is posted as it finishes, are added by code after your lead-in, so do not repeat them.`,
  }
}

/** A priced chain waiting for one yes; the total and the question are code's. */
export function listChainPriceAsk(
  chain: GenerationJob[],
  costUsd: number,
  note?: string,
): Listing {
  return {
    head: 'the steps:',
    keep: `${chain.length} steps, about ${formatUsd(costUsd)} in total.${note ? ` ${note}` : ''} reply **yes** to run them all or **no** to cancel.`,
    items: chainItems(chain),
    tail: '',
    facts: `The user's request takes ${chain.length} steps, one after another. It costs money, so nothing runs until they agree. The list names each step with its model and price. The total and the question (reply yes to run all, no to cancel) are added by code after your lead-in, so do not repeat them.`,
  }
}

/** Why a chain was not started, naming the step (0-based) that stopped it. */
export const formatStepBlocked = (step: number, why: string) =>
  `i didn't start anything: step ${step + 1} can't be done. ${why}`

export const formatTooManySteps = (most: number, asked: number) =>
  `i can do at most ${most} steps in one go and that's ${asked}, so i didn't start any. ask for fewer and do the rest after.`

/** A reason as a sentence, so that several read apart. */
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`)

/** Why the model cannot do it, and what could. */
export function listIncapable(
  reasons: string[],
  alternatives: ListedModel[],
  more = 0,
): Listing {
  const why = reasons.map(sentence).join(' ')

  return {
    head: 'these could do it, reply with a number:',
    keep: why,
    items: numberedItems(alternatives),
    tail: '',
    note:
      more > 0
        ? `${more} more can too. ask which models there are to see them.`
        : undefined,
    facts: `The model cannot do what they asked. Why: ${why} The reason is added by code after your lead-in, so do not repeat it. The list numbers models that could do it, with prices. Ask them to reply with a number to pick one.`,
  }
}

export const formatIncapable = (
  reasons: string[],
  alternatives: ListedModel[],
) =>
  alternatives.length > 0
    ? renderListing(listIncapable(reasons, alternatives))
    : reasons.map(sentence).join(' ')

/** The default model is gone; says which one stands in. */
export const formatDefaultFallback = (missing: string, used: string) =>
  `the default model ${missing} isn't available any more, so i'm using the cheapest one, ${used}.`

/** A special job has no default; says which model does it. */
export const formatCheapestForJob = (job: SpecialJob, used: string) =>
  `you didn't name a model, so i'm using the cheapest ${job.replace(/-/g, ' ')} one, ${used}.`

/** The default model cannot take the media; says which one does the job. */
export const formatDefaultReplaced = (
  unfit: string,
  why: string,
  used: string,
) =>
  `the default model ${unfit} ${why}, so i'm using the cheapest one that can, ${used}.`

/** No model of the kind can take the media. */
export const formatNoneCapable = (
  taskType: TaskType,
  model: string,
  why: string,
) =>
  `none of the ${taskTypeLabel(taskType)} models can take that: ${model} ${why}.`

const STATE_TEXT: Record<JobStatus, string> = {
  awaiting_confirmation: 'waiting for your yes',
  preparing: 'getting the inputs ready',
  waiting: 'queued',
  submitted: 'being made',
  delivering: 'almost done',
  completed: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  expired: 'expired, never confirmed',
}

/** The user's recent jobs, newest first, one line each. */
export function listJobs(jobs: GenerationJob[]): Listing {
  const items = jobs.map(job => {
    const parts = [`**${job.model}**: ${STATE_TEXT[job.status]}`]
    if (job.estimatedCostUsd !== null) {
      parts.push(`about ${formatUsd(job.estimatedCostUsd)}`)
    }
    const links = job.outputs.map(output => output.publicUrl)
    if (job.status === 'completed' && links.length > 0) {
      parts.push(links.join(' '))
    }
    return `- ${parts.join(' — ')}`
  })

  return {
    head: 'your recent generations here:',
    items,
    tail: '',
    facts: `The user asked how their generations are going. The list shows their ${plural(jobs.length, 'most recent job')} here, newest first, with each one's state and cost. Do not write links; the list already has them.`,
  }
}

export const formatJobs = (jobs: GenerationJob[]) =>
  renderListing(listJobs(jobs))
