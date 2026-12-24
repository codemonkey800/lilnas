'use client'

import { Button, EmptyState, Select, Skeleton, Spinner } from '@lilnas/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useId, useRef, useState } from 'react'

import type { GenerationJobView } from 'src/api/api.types'
import type { JobStatus } from 'src/generation/generation.types'
import {
  GENERATION_KEYS,
  isInFlight,
  useGenerationJobs,
} from 'src/queries/useGeneration'

import { CancelJobDialog } from './CancelJobDialog'
import { STATUS_OPTIONS } from './format'
import { JobList } from './JobList'
import { ErrorNote } from './shared'

const ANY = 'all'

interface PersonChoice {
  id: string
  name: string
}

/** Runs `effect` when `value` moves from one known value to another. */
function useOnChange(value: number | undefined, effect: () => void) {
  const previous = useRef(value)

  useEffect(() => {
    const before = previous.current
    previous.current = value
    if (before !== undefined && before !== value) effect()
  }, [value, effect])
}

function FilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string
  /** A `count` trails its option, and describes it to a screen reader. */
  options: { value: string; label: string; count?: number }[]
  onChange: (value: string) => void
}) {
  const id = useId()

  return (
    <div className="sm:w-60">
      <Select.Root
        items={Object.fromEntries(options.map(o => [o.value, o.label]))}
        value={value}
        onValueChange={next => {
          if (typeof next === 'string') onChange(next)
        }}
      >
        <Select.Trigger aria-label={label}>
          <Select.Value />
        </Select.Trigger>
        <Select.Popup>
          {options.map(o =>
            o.count === undefined ? (
              <Select.Item key={o.value} value={o.value}>
                {o.label}
              </Select.Item>
            ) : (
              <Select.Item
                key={o.value}
                aria-describedby={`${id}-${o.value}`}
                className="[&>*:first-child]:flex"
                value={o.value}
              >
                <span className="min-w-0 flex-1 truncate">{o.label}</span>
                <span
                  aria-hidden
                  className="shrink-0 pl-3 font-mono text-mono-sm text-ink-3"
                  id={`${id}-${o.value}`}
                >
                  {o.count}
                </span>
              </Select.Item>
            ),
          )}
        </Select.Popup>
      </Select.Root>
    </div>
  )
}

function ListSkeleton() {
  return (
    <div
      aria-label="Loading jobs"
      className="flex flex-col gap-4"
      role="status"
    >
      <div className="flex items-center gap-2 text-sm text-ink-3">
        <Spinner size={14} />
        Fetching jobs…
      </div>
      <div className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-3">
        {[1, 2, 3, 4, 5].map(i => (
          <div key={i} className="flex items-center gap-4">
            <Skeleton className="h-4 flex-1 rounded-xs" />
            <Skeleton className="h-6 w-24 rounded-full" />
            <Skeleton className="hidden h-4 w-40 rounded-xs md:block" />
          </div>
        ))}
      </div>
    </div>
  )
}

export function JobsSection({
  activeJobs,
  people,
}: {
  /** Undefined until the summary has loaded. */
  activeJobs: number | undefined
  /** Everyone the person filter offers, before the jobs add their own. */
  people: PersonChoice[]
}) {
  const queryClient = useQueryClient()
  const [status, setStatus] = useState<JobStatus | typeof ANY>(ANY)
  const [person, setPerson] = useState<PersonChoice | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState<GenerationJobView | null>(null)

  const list = useGenerationJobs(
    {
      status: status === ANY ? undefined : status,
      userId: person?.id,
    },
    activeJobs ?? 0,
  )
  const jobs = list.data?.pages.flatMap(page => page.jobs) ?? []
  const filtered = status !== ANY || person !== null

  // The list and the summary each learn of a finished job on their own
  // clock: whichever sees it first has the other read again.
  const refreshJobs = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: GENERATION_KEYS.jobs })
  }, [queryClient])
  const refreshSummary = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: GENERATION_KEYS.summary })
  }, [queryClient])
  useOnChange(activeJobs, refreshJobs)
  useOnChange(
    list.data ? jobs.filter(isInFlight).length : undefined,
    refreshSummary,
  )

  const choices = new Map<string, string>()
  for (const p of people) choices.set(p.id, p.name)
  for (const job of jobs) choices.set(job.userId, job.userName)
  if (person) choices.set(person.id, person.name)

  const clearFilters = () => {
    setStatus(ANY)
    setPerson(null)
  }

  // The first page carries the counts, and every refresh re-reads it.
  const counts = list.data?.pages[0]?.counts
  const statusOptions = [
    {
      value: ANY,
      label: 'All statuses',
      count:
        counts && Object.values(counts.byStatus).reduce((a, b) => a + b, 0),
    },
    ...STATUS_OPTIONS.map(option => ({
      ...option,
      count: counts?.byStatus[option.value],
    })),
  ]
  const retry = (
    <Button icon="refresh" variant="accent" onClick={() => void list.refetch()}>
      Try again
    </Button>
  )

  return (
    <section aria-label="Jobs" className="flex flex-col gap-4">
      <header className="flex flex-col gap-0.5">
        <h2 className="text-h3">Jobs</h2>
        <p className="text-cap text-ink-3">
          Newest first. Open a row for its inputs, the request and any error.
        </p>
      </header>

      <div className="flex gap-3 max-sm:flex-col sm:items-center">
        <FilterSelect
          label="Filter by status"
          options={statusOptions}
          value={status}
          onChange={value => setStatus(value as JobStatus | typeof ANY)}
        />
        <FilterSelect
          label="Filter by person"
          options={[
            { value: ANY, label: 'Everyone' },
            ...[...choices].map(([value, label]) => ({ value, label })),
          ]}
          value={person?.id ?? ANY}
          onChange={id =>
            setPerson(id === ANY ? null : { id, name: choices.get(id) ?? id })
          }
        />
        {counts && (
          <p className="font-mono text-mono-sm text-ink-3 sm:ml-auto">
            {counts.total === 0
              ? '0 jobs'
              : `${jobs.length} of ${counts.total}`}
          </p>
        )}
      </div>

      {list.isLoading && <ListSkeleton />}
      {list.error && (
        <div className="flex flex-col items-start gap-3">
          <ErrorNote lead="Couldn’t load the jobs.">
            The bot’s API didn’t answer. Try again in a minute.
          </ErrorNote>
          {retry}
        </div>
      )}
      {list.data && jobs.length === 0 && (
        <div className="rounded-lg border border-line bg-surface">
          {filtered ? (
            <EmptyState
              action={
                <Button variant="outline" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
              body="Nothing matches that status and person. Clear the filters to see them all."
              title="No jobs match"
            />
          ) : (
            <EmptyState
              body="Ask the bot for an image or a video in Discord and the job shows up here."
              title="No jobs yet"
            />
          )}
        </div>
      )}
      {jobs.length > 0 && (
        <JobList
          jobs={jobs}
          now={new Date()}
          openId={openId}
          onCancel={setCancelling}
          onToggle={id => setOpenId(open => (open === id ? null : id))}
        />
      )}
      {list.hasNextPage && (
        <div className="flex flex-col items-center gap-2">
          <Button
            loading={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            Load more
          </Button>
          <p className="font-mono text-mono-sm text-ink-3">
            Showing {jobs.length} of {counts?.matching}
          </p>
        </div>
      )}

      <CancelJobDialog
        job={jobs.find(job => job.id === cancelling?.id) ?? cancelling}
        onClose={() => setCancelling(null)}
      />
    </section>
  )
}
