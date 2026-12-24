'use client'

import { Button, Icon, Note, Skeleton, Switch, useToast } from '@lilnas/ui'
import { cns } from '@lilnas/utils/cns'

import type {
  GenerationSettingsResponse,
  GenerationSummary,
} from 'src/api/api.types'
import { formatUsd } from 'src/generation/money'
import { useUpdateGenerationSettings } from 'src/queries/useGeneration'

import { ErrorNote, SectionCard } from './shared'

function Stat({
  label,
  value,
  muted,
}: {
  label: string
  value: string | null
  muted?: boolean
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-label whitespace-nowrap text-ink-3 uppercase">
        {label}
      </dt>
      <dd
        className={cns('font-mono text-h2 tabular-nums', muted && 'text-ink-4')}
      >
        {value ?? <Skeleton className="mt-1 h-4 w-16 rounded-xs" />}
      </dd>
    </div>
  )
}

export function StatusSection({
  settings,
  summary,
  summaryFailed,
  onRetry,
}: {
  settings: GenerationSettingsResponse
  summary: GenerationSummary | undefined
  summaryFailed: boolean
  onRetry: () => void
}) {
  const update = useUpdateGenerationSettings()
  const toast = useToast()
  const { enabled, maxConcurrentTotal } = settings
  const noBalance = summaryFailed || summary?.balanceUsd === null

  const toggle = (next: boolean) =>
    update.mutate(
      { enabled: next },
      {
        onSuccess: () =>
          toast.show({
            title: next ? 'Generation turned on' : 'Generation turned off',
            tone: 'ok',
          }),
      },
    )

  const balance =
    summary?.balanceUsd != null
      ? formatUsd(summary.balanceUsd)
      : noBalance
        ? '—'
        : null
  const inFlight = summary
    ? `${summary.activeJobs} of ${maxConcurrentTotal}`
    : summaryFailed
      ? '—'
      : null

  return (
    <SectionCard
      subtitle="Whether the bot takes generation requests."
      title="Status"
    >
      <div className="flex gap-5 max-sm:flex-col sm:items-start sm:justify-between">
        <div className="flex flex-col gap-1.5">
          <Switch
            checked={enabled}
            className="font-medium"
            disabled={update.isPending}
            label={enabled ? 'Generation is on' : 'Generation is off'}
            onCheckedChange={toggle}
          />
          <p className="pl-11 text-cap text-ink-3">
            {enabled
              ? 'The bot takes requests from the people listed under Access.'
              : 'The bot refuses every request until you turn this back on.'}
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-x-10 gap-y-3">
          <Stat label="MuAPI balance" muted={noBalance} value={balance} />
          <Stat label="Jobs in flight" value={inFlight} />
        </dl>
      </div>

      {noBalance && (
        <div className="flex flex-col items-start gap-3">
          <Note
            className="w-full"
            icon={<Icon name="alert" />}
            lead="Couldn’t read the MuAPI balance."
            tone="warn"
          >
            {summaryFailed ? 'The bot’s API' : 'MuAPI'} didn’t answer. Try again
            in a minute.
          </Note>
          <Button icon="refresh" size="sm" onClick={onRetry}>
            Try again
          </Button>
        </div>
      )}
      {summary?.sandbox && (
        <Note lead="Sandbox key." tone="accent">
          Mock results, nothing is charged.
        </Note>
      )}
      {update.error && (
        <ErrorNote lead="Couldn’t change the switch.">
          {update.error.message}
        </ErrorNote>
      )}
    </SectionCard>
  )
}
