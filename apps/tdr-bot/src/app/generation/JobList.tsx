import { Button, Icon, Table } from '@lilnas/ui'
import { cns } from '@lilnas/utils/cns'
import { Fragment, type ReactNode } from 'react'

import type { GenerationJobView } from 'src/api/api.types'

import {
  ago,
  clockOrDate,
  costLabel,
  jobOutcome,
  shortUrl,
  stepLabel,
  TASK_LABELS,
} from './format'
import { JobDetail, StatusBadge } from './JobDetail'

interface JobListProps {
  jobs: GenerationJobView[]
  now: Date
  openId: string | null
  onToggle: (id: string) => void
  onCancel: (job: GenerationJobView) => void
}

/** The column widths of the desktop table; the prompt takes what is left. */
const COLUMNS: { header: string; width: string; hidden?: boolean }[] = [
  { header: 'Details', width: 'w-11', hidden: true },
  { header: 'When', width: 'w-24' },
  { header: 'Who', width: 'w-[116px]' },
  { header: 'Task', width: 'w-28' },
  { header: 'Model', width: 'w-[184px]' },
  { header: 'Status', width: 'w-[212px]' },
  { header: 'Cost', width: 'w-[76px]' },
  { header: 'Prompt and result', width: '' },
  { header: 'Actions', width: 'w-[96px]', hidden: true },
]

function Outcome({ job }: { job: GenerationJobView }): ReactNode {
  const outcome = jobOutcome(job)
  if (!outcome) return null

  if (outcome.kind === 'result') {
    return (
      <span className="flex min-w-0 items-center gap-2">
        <a
          className="inline-flex min-w-0 items-center gap-1 font-mono text-mono-sm text-accent-hi hover:underline"
          href={outcome.url}
          rel="noreferrer"
          target="_blank"
        >
          <span className="truncate">{shortUrl(outcome.url)}</span>
          <Icon className="shrink-0" name="external" size={12} />
        </a>
        {outcome.more > 0 && (
          <span className="shrink-0 text-cap text-ink-3">+{outcome.more}</span>
        )}
      </span>
    )
  }

  return (
    <span
      className={cns(
        'block truncate text-cap',
        outcome.kind === 'error' ? 'text-bad' : 'text-ink-3',
      )}
      title={outcome.text}
    >
      {outcome.text}
    </span>
  )
}

function CancelButton({
  job,
  className,
  onCancel,
}: {
  job: GenerationJobView
  className?: string
  onCancel: (job: GenerationJobView) => void
}) {
  if (!job.cancellable) return null

  return (
    <Button
      className={className}
      size="sm"
      variant="bad"
      onClick={() => onCancel(job)}
    >
      Cancel
    </Button>
  )
}

function JobTable({ jobs, now, openId, onToggle, onCancel }: JobListProps) {
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface max-xl:hidden">
      <Table.Root className="table-fixed">
        <caption className="sr-only">Jobs</caption>
        <colgroup>
          {COLUMNS.map(column => (
            <col key={column.header} className={column.width} />
          ))}
        </colgroup>
        <Table.Head>
          <Table.Row>
            {COLUMNS.map(column => (
              <Table.Th
                key={column.header}
                align={column.header === 'Cost' ? 'right' : 'left'}
                scope="col"
              >
                <span className={cns(column.hidden && 'sr-only')}>
                  {column.header}
                </span>
              </Table.Th>
            ))}
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {jobs.map(job => {
            const open = job.id === openId
            const step = stepLabel(job, jobs)

            return (
              <Fragment key={job.id}>
                <Table.Row
                  className={cns(open && 'bg-surface-2')}
                  data-job={job.id}
                >
                  <Table.Td className="align-top">
                    <button
                      aria-expanded={open}
                      aria-label={`${open ? 'Hide' : 'Show'} details for ${job.id}`}
                      className="-my-1 grid size-7 place-items-center rounded-md text-ink-3 transition-colors duration-200 ease-standard hover:bg-surface-2 hover:text-ink"
                      type="button"
                      onClick={() => onToggle(job.id)}
                    >
                      <Icon
                        className={cns(
                          'transition-transform duration-200 ease-standard',
                          !open && '-rotate-90',
                        )}
                        name="chevron"
                        size={14}
                      />
                    </button>
                  </Table.Td>
                  <Table.Td className="align-top">
                    <span className="block font-mono text-mono-sm">
                      {ago(job.createdAt, now)}
                    </span>
                    <span className="block font-mono text-mono-sm text-ink-3">
                      {clockOrDate(job.createdAt, now)}
                    </span>
                  </Table.Td>
                  <Table.Td className="align-top">
                    <span className="block truncate">{job.userName}</span>
                  </Table.Td>
                  <Table.Td className="align-top">
                    <span className="block">{TASK_LABELS[job.taskType]}</span>
                    {step && (
                      <span className="block font-mono text-mono-sm text-ink-3">
                        {step}
                      </span>
                    )}
                  </Table.Td>
                  <Table.Td className="align-top">
                    <span
                      className="block truncate font-mono text-mono-sm"
                      title={job.model}
                    >
                      {job.model}
                    </span>
                  </Table.Td>
                  <Table.Td className="align-top">
                    <StatusBadge job={job} />
                  </Table.Td>
                  <Table.Td
                    align="right"
                    className="align-top font-mono text-mono-sm"
                  >
                    {costLabel(job)}
                  </Table.Td>
                  <Table.Td className="align-top">
                    <p className="truncate" title={job.promptSummary}>
                      {job.promptSummary}
                    </p>
                    <div className="mt-1">
                      <Outcome job={job} />
                    </div>
                  </Table.Td>
                  <Table.Td align="right" className="align-top">
                    <CancelButton
                      className="-my-1"
                      job={job}
                      onCancel={onCancel}
                    />
                  </Table.Td>
                </Table.Row>
                {open && (
                  <tr>
                    <td
                      className="border-b border-line-soft bg-bg-sunk p-5"
                      colSpan={COLUMNS.length}
                    >
                      <JobDetail job={job} />
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </Table.Body>
      </Table.Root>
    </div>
  )
}

function Cell({
  term,
  className,
  children,
}: {
  term: string
  className?: string
  children: ReactNode
}) {
  return (
    <div className={cns('min-w-0', className)}>
      <dt className="text-label text-ink-3 uppercase">{term}</dt>
      <dd>{children}</dd>
    </div>
  )
}

function JobCards({ jobs, now, openId, onToggle, onCancel }: JobListProps) {
  return (
    <ul aria-label="Job cards" className="flex flex-col gap-2 xl:hidden">
      {jobs.map(job => {
        const open = job.id === openId
        const step = stepLabel(job, jobs)

        return (
          <li
            key={job.id}
            className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3"
          >
            <div className="flex items-start justify-between gap-3">
              <p className="line-clamp-2 min-w-0 text-[13.5px] font-medium">
                {job.promptSummary}
              </p>
              <StatusBadge job={job} />
            </div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5">
              <Cell term="Who">
                <span className="block truncate text-[13.5px]">
                  {job.userName}
                </span>
              </Cell>
              <Cell term="When">
                <span className="font-mono text-mono-sm">
                  {ago(job.createdAt, now)} · {clockOrDate(job.createdAt, now)}
                </span>
              </Cell>
              <Cell term="Task">
                <span className="text-[13.5px]">
                  {TASK_LABELS[job.taskType]}
                </span>
                {step && (
                  <span className="block font-mono text-mono-sm text-ink-3">
                    {step}
                  </span>
                )}
              </Cell>
              <Cell term="Cost">
                <span className="font-mono text-mono-sm tabular-nums">
                  {costLabel(job)}
                </span>
              </Cell>
              <Cell className="col-span-2" term="Model">
                <span className="block truncate font-mono text-mono-sm">
                  {job.model}
                </span>
              </Cell>
            </dl>
            <Outcome job={job} />
            <div className="flex gap-2">
              <Button
                aria-expanded={open}
                className="flex-1"
                icon="chevron"
                onClick={() => onToggle(job.id)}
              >
                {open ? 'Hide details' : 'Details'}
              </Button>
              <CancelButton className="flex-1" job={job} onCancel={onCancel} />
            </div>
            {open && (
              <JobDetail className="border-t border-line-soft pt-3" job={job} />
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** A table from `xl` up, where its nine columns fit, and cards below it. */
export function JobList(props: JobListProps) {
  return (
    <>
      <JobTable {...props} />
      <JobCards {...props} />
    </>
  )
}
