/** Rounds a USD amount to 4 decimals, the precision jobs are stored at. */
export function roundUsd(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000
}

/**
 * Formats a USD amount for Discord and the admin page: two decimals from
 * $0.10 up, otherwise up to four with trailing zeros dropped; `$0` for zero.
 */
export function formatUsd(n: number): string {
  const value = roundUsd(n)
  if (value === 0) return '$0'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (abs >= 0.1) return `${sign}$${abs.toFixed(2)}`
  return `${sign}$${abs.toFixed(4).replace(/0+$/, '')}`
}
