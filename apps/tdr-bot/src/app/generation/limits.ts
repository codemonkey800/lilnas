import { formatUsd } from 'src/generation/money'
import type {
  GenerationSettings,
  GenerationSettingsPatch,
} from 'src/generation/settings/generation-settings.schema'

export const LIMIT_KEYS = [
  'autoRunMaxUsd',
  'dailyCapUsd',
  'maxConcurrentPerUser',
  'maxConcurrentTotal',
] as const

export type LimitKey = (typeof LIMIT_KEYS)[number]
export type Limits = Pick<GenerationSettings, LimitKey>
/** The fields as typed. */
export type LimitsDraft = Record<LimitKey, string>
export type LimitErrors = Partial<Record<LimitKey, string>>

/**
 * The limits "Reset to defaults" writes. A copy of
 * `DEFAULT_GENERATION_SETTINGS`, which lives in a server-only module; a test
 * keeps the two equal.
 */
export const DEFAULT_LIMITS: Limits = {
  autoRunMaxUsd: 0.25,
  dailyCapUsd: 10,
  maxConcurrentPerUser: 2,
  maxConcurrentTotal: 4,
}

const MONEY_KEYS: readonly LimitKey[] = ['autoRunMaxUsd', 'dailyCapUsd']
const MAX_USD = 1000
const MAX_CONCURRENT = 20

const isMoney = (key: LimitKey) => MONEY_KEYS.includes(key)

/** Two decimals, or more when the stored value has them. */
function moneyText(value: number): string {
  const fixed = value.toFixed(2)
  return Number(fixed) === value ? fixed : String(value)
}

export function toDraft(limits: Limits): LimitsDraft {
  return {
    autoRunMaxUsd: moneyText(limits.autoRunMaxUsd),
    dailyCapUsd: moneyText(limits.dailyCapUsd),
    maxConcurrentPerUser: String(limits.maxConcurrentPerUser),
    maxConcurrentTotal: String(limits.maxConcurrentTotal),
  }
}

/** The number a field holds, or null when it isn't one of the right shape. */
function parseField(key: LimitKey, text: string): number | null {
  const value = text.trim()
  const shape = isMoney(key) ? /^\$?(\d+(\.\d{1,4})?|\.\d{1,4})$/ : /^\d+$/

  return shape.test(value) ? Number(value.replace('$', '')) : null
}

/** A field counts as changed by value: `10` and `10.00` are the same. */
function changedKeys(draft: LimitsDraft, saved: Limits): LimitKey[] {
  return LIMIT_KEYS.filter(key => parseField(key, draft[key]) !== saved[key])
}

export function isDirty(draft: LimitsDraft, saved: Limits): boolean {
  return changedKeys(draft, saved).length > 0
}

const MONEY_EXAMPLES: Partial<Record<LimitKey, string>> = {
  autoRunMaxUsd: '0.25',
  dailyCapUsd: '10.00',
}

function fieldError(key: LimitKey, text: string): string | undefined {
  const value = parseField(key, text)

  if (isMoney(key)) {
    if (value === null) {
      return `Enter an amount in dollars, like ${MONEY_EXAMPLES[key]}.`
    }
    return value > MAX_USD
      ? `Enter an amount up to ${formatUsd(MAX_USD)}.`
      : undefined
  }

  return value === null || value < 1 || value > MAX_CONCURRENT
    ? `Enter a whole number from 1 to ${MAX_CONCURRENT}.`
    : undefined
}

export function validateLimits(draft: LimitsDraft): LimitErrors {
  const errors: LimitErrors = {}
  for (const key of LIMIT_KEYS) {
    const error = fieldError(key, draft[key])
    if (error) errors[key] = error
  }

  const overall = Number(draft.maxConcurrentTotal)
  if (
    !errors.maxConcurrentPerUser &&
    !errors.maxConcurrentTotal &&
    Number(draft.maxConcurrentPerUser) > overall
  ) {
    errors.maxConcurrentPerUser = `Per person can’t be more than the ${overall} allowed overall.`
  }

  return errors
}

/** Only what changed; call after `validateLimits` found nothing. */
export function buildLimitsPatch(
  draft: LimitsDraft,
  saved: Limits,
): GenerationSettingsPatch {
  return Object.fromEntries(
    changedKeys(draft, saved).map(key => [key, parseField(key, draft[key])]),
  )
}
