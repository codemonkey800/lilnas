import type { GenerationSummary, MemberInfo } from 'src/api/api.types'
import { formatUsd } from 'src/generation/money'

export interface Person {
  id: string
  name: string
  /** Absent for someone who isn't a member the bot can see. */
  username: string | null
  avatarUrl: string | null
}

export function toPerson(
  id: string,
  members: readonly MemberInfo[],
  fallbackName = id,
): Person {
  const member = members.find(m => m.id === id)

  return {
    id,
    name: member?.displayName ?? fallbackName,
    username: member?.username ?? null,
    avatarUrl: member?.avatarUrl ?? null,
  }
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/)
  const letters =
    words.length > 1
      ? words[0].charAt(0) + words[words.length - 1].charAt(0)
      : words[0].slice(0, 2)

  return letters.toUpperCase() || '?'
}

/** The people added on this page; an owner among them is listed as an owner. */
export function addedIds(settings: {
  ownerUserIds: string[]
  allowedUserIds: string[]
}): string[] {
  return settings.allowedUserIds.filter(
    id => !settings.ownerUserIds.includes(id),
  )
}

export function withUser(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? [...ids] : [...ids, id]
}

export function withoutUser(ids: readonly string[], id: string): string[] {
  return ids.filter(other => other !== id)
}

export interface SpendRow extends Person {
  spentUsd: number
  /** Null for an owner, who has no cap. */
  capUsd: number | null
  atCap: boolean
  /** ISO time there is room again; null when below the cap or unknown. */
  roomAt: string | null
}

/**
 * Everyone who may spend, plus anyone who has, biggest spender first. People
 * with nothing in the window show at $0.
 */
export function spendRows(
  settings: {
    ownerUserIds: string[]
    allowedUserIds: string[]
    dailyCapUsd: number
  },
  spend: GenerationSummary['spend'],
  members: readonly MemberInfo[],
): SpendRow[] {
  const ids = [
    ...new Set([
      ...settings.ownerUserIds,
      ...settings.allowedUserIds,
      ...spend.map(row => row.userId),
    ]),
  ]

  return ids
    .map(id => {
      const row = spend.find(r => r.userId === id)
      const spentUsd = row?.spentUsd ?? 0
      const capUsd = settings.ownerUserIds.includes(id)
        ? null
        : (row?.capUsd ?? settings.dailyCapUsd)

      return {
        ...toPerson(id, members, row?.userName),
        spentUsd,
        capUsd,
        atCap: capUsd !== null && spentUsd > 0 && spentUsd >= capUsd,
        roomAt: row?.roomAt ?? null,
      }
    })
    .sort((a, b) => b.spentUsd - a.spentUsd)
}

export function spendDetail(row: Pick<SpendRow, 'spentUsd' | 'capUsd'>) {
  return row.capUsd === null
    ? `${formatUsd(row.spentUsd)}, no cap`
    : `${formatUsd(row.spentUsd)} of ${formatUsd(row.capUsd)}`
}
