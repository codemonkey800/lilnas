import { Avatar, Icon, Meter, Skeleton } from '@lilnas/ui'

import { formatUsd } from 'src/generation/money'

import { formatClock } from './format'
import { initials, spendDetail, type SpendRow } from './people'
import { ErrorNote, SectionCard } from './shared'

function AtCapNote({ roomAt }: { roomAt: string | null }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-cap text-bad">
      <Icon className="shrink-0" name="alert" size={12} />
      {roomAt ? (
        <>
          At the cap
          <span className="font-mono text-mono-sm">
            Room again at {formatClock(roomAt)}
          </span>
        </>
      ) : (
        'At the cap. New jobs wait until older ones pass 24 hours.'
      )}
    </p>
  )
}

export function SpendSection({
  rows,
  loading,
  failed,
}: {
  rows: SpendRow[]
  loading: boolean
  failed: boolean
}) {
  const total = rows.reduce((sum, row) => sum + row.spentUsd, 0)

  return (
    <SectionCard
      subtitle="The bot’s estimates for the last 24 hours, against each person’s cap. Failed and expired jobs don’t count, nor do jobs cancelled before MuAPI accepted them."
      title="Spend"
    >
      {loading && (
        <div
          aria-label="Loading spend"
          className="flex flex-col gap-2"
          role="status"
        >
          <Skeleton className="h-3 w-full rounded-xs" />
          <Skeleton className="h-3 w-2/3 rounded-xs" />
        </div>
      )}
      {failed && (
        <ErrorNote lead="Couldn’t load the spend.">
          The bot’s API didn’t answer. Try again in a minute.
        </ErrorNote>
      )}
      {!loading && !failed && (
        <>
          {total === 0 && (
            <p className="text-sm text-ink-3">
              No one has spent anything in the last 24 hours.
            </p>
          )}
          <ul aria-label="Spend per person" className="flex flex-col gap-4">
            {rows.map(row => (
              <li key={row.id} className="flex items-start gap-3">
                <Avatar
                  aria-hidden
                  initials={initials(row.name)}
                  size={32}
                  src={row.avatarUrl ?? undefined}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  {row.capUsd === null ? (
                    <p className="flex items-baseline justify-between gap-3 text-sm text-ink">
                      <span>{row.name}</span>
                      <span className="text-ink-3 tabular-nums">
                        {spendDetail(row)}
                      </span>
                    </p>
                  ) : (
                    <Meter
                      detail={spendDetail(row)}
                      label={row.name}
                      max={row.capUsd}
                      value={row.spentUsd}
                    />
                  )}
                  {row.atCap && <AtCapNote roomAt={row.roomAt} />}
                </div>
              </li>
            ))}
          </ul>
          <div className="flex flex-col gap-1 border-t border-line-soft pt-3">
            <p className="flex items-baseline justify-between text-sm">
              <span className="font-medium text-ink-2">
                Everyone, last 24 hours
              </span>
              <span className="font-mono text-mono font-semibold tabular-nums">
                {formatUsd(total)}
              </span>
            </p>
            <p className="text-cap text-ink-3">
              These are estimates. The MuAPI balance under Status is what was
              really charged.
            </p>
          </div>
        </>
      )}
    </SectionCard>
  )
}
