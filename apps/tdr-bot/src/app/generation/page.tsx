'use client'

import { Skeleton } from '@lilnas/ui'

import {
  useGenerationSettings,
  useGenerationSummary,
} from 'src/queries/useGeneration'
import { useMembers } from 'src/queries/useMembers'

import { AccessSection } from './AccessSection'
import { JobsSection } from './JobsSection'
import { LimitsSection } from './LimitsSection'
import { ModelsSection } from './ModelsSection'
import { spendRows } from './people'
import { ErrorNote, SectionCard } from './shared'
import { SpendSection } from './SpendSection'
import { StatusSection } from './StatusSection'

const SETTINGS_SECTIONS = ['Status', 'Access', 'Limits', 'Default models']

function SettingsSkeleton() {
  return (
    <div
      aria-label="Loading generation settings"
      className="flex flex-col gap-6"
      role="status"
    >
      {SETTINGS_SECTIONS.map(title => (
        <SectionCard key={title} title={title}>
          <div className="flex flex-col gap-2">
            <Skeleton className="h-3 w-full rounded-xs" />
            <Skeleton className="h-3 w-11/12 rounded-xs" />
            <Skeleton className="h-3 w-2/3 rounded-xs" />
          </div>
        </SectionCard>
      ))}
    </div>
  )
}

export default function GenerationPage() {
  const settings = useGenerationSettings()
  const summary = useGenerationSummary()
  const members = useMembers()

  const rows = settings.data
    ? spendRows(settings.data, summary.data?.spend ?? [], members.data ?? [])
    : []
  const summaryFailed = !!summary.error && !summary.data

  return (
    <div className="mx-auto flex w-full max-w-[1216px] flex-col gap-6 px-4 py-5 md:px-8 md:py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-h1">Generation</h1>
        <p className="text-sm text-ink-3">
          Who may ask the bot for images and video, what it may spend, and what
          every job did.
        </p>
      </header>

      {settings.isLoading && <SettingsSkeleton />}
      {settings.error && !settings.data && (
        <ErrorNote lead="Couldn’t load the generation settings.">
          The API didn’t answer. Reload the page to try again.
        </ErrorNote>
      )}
      {settings.data && (
        <>
          <StatusSection
            settings={settings.data}
            summary={summary.data}
            summaryFailed={summaryFailed}
            onRetry={() => void summary.refetch()}
          />
          <AccessSection
            members={members.data}
            membersFailed={!!members.error}
            settings={settings.data}
          />
          <LimitsSection settings={settings.data} />
          <ModelsSection settings={settings.data} />
          <SpendSection
            failed={summaryFailed}
            loading={summary.isLoading}
            rows={rows}
          />
        </>
      )}

      <JobsSection activeJobs={summary.data?.activeJobs} people={rows} />
    </div>
  )
}
