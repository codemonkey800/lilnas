'use client'

import { Badge, Icon } from '@lilnas/ui'
import { cns } from '@lilnas/utils/cns'
import { useState } from 'react'

import type { GenerationJobView } from 'src/api/api.types'
import { formatUsd } from 'src/generation/money'
import { useGenerationJob } from 'src/queries/useGeneration'

import {
  costLabel,
  inputFileUrl,
  inputLines,
  muapiUrl,
  shortUrl,
  STATUS_DISPLAY,
  stepNote,
  TASK_LABELS,
  timestamp,
} from './format'
import { ErrorNote } from './shared'

export function StatusBadge({ job }: { job: GenerationJobView }) {
  const { label, tone, live } = STATUS_DISPLAY[job.status]

  return (
    <Badge live={live} tone={tone}>
      {label}
    </Badge>
  )
}

function Heading({ children }: { children: string }) {
  return <h4 className="text-label text-ink-3 uppercase">{children}</h4>
}

function Chain({ jobId }: { jobId: string }) {
  const { data, error } = useGenerationJob(jobId)

  return (
    <div className="flex flex-col gap-2">
      <Heading>Chain</Heading>
      {error && (
        <p className="text-cap text-bad" role="alert">
          Couldn’t load the other steps.
        </p>
      )}
      {!data && !error && (
        <p className="text-cap text-ink-3">Fetching the steps…</p>
      )}
      {data?.chain && (
        <ol aria-label="Chain steps" className="flex flex-col gap-2">
          {data.chain.map(step => (
            <li
              key={step.id}
              aria-current={step.id === jobId ? 'step' : undefined}
              className={cns(
                'flex gap-3 rounded-md border bg-surface px-3 py-2.5',
                step.id === jobId ? 'border-accent-dim' : 'border-line',
              )}
            >
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-surface-2 font-mono text-mono-sm text-ink-2">
                {step.stepIndex + 1}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex gap-x-3 gap-y-1 max-sm:flex-col sm:flex-wrap sm:items-center">
                  <span className="text-[13.5px] font-medium">
                    {TASK_LABELS[step.taskType]}
                  </span>
                  <span className="font-mono text-mono-sm text-ink-3">
                    {step.model}
                  </span>
                </div>
                <span className="text-cap text-ink-3">{stepNote(step)}</span>
              </div>
              <div className="flex shrink-0 gap-2 max-sm:flex-col max-sm:items-end sm:items-center">
                <StatusBadge job={step} />
                <span className="font-mono text-mono-sm text-ink-2 tabular-nums">
                  {costLabel(step)}
                </span>
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

const MEDIA_CLASS =
  'max-h-64 max-w-full self-start rounded-md border border-line bg-surface'

/** The file itself; a note once it is gone (downloads last a day). */
function InputMedia({ src, kind }: { src: string; kind: string }) {
  const [failed, setFailed] = useState(false)

  if (failed) {
    return (
      <p className="text-cap text-ink-3">This file is no longer available.</p>
    )
  }

  if (kind === 'video') {
    return (
      <video
        aria-label="Input video"
        className={MEDIA_CLASS}
        controls
        playsInline
        preload="metadata"
        src={src}
        onError={() => setFailed(true)}
      />
    )
  }

  return (
    <a className="self-start" href={src} rel="noreferrer" target="_blank">
      <img
        alt="Input image"
        className={MEDIA_CLASS}
        referrerPolicy="no-referrer"
        src={src}
        onError={() => setFailed(true)}
      />
    </a>
  )
}

function Input({
  jobId,
  input,
}: {
  jobId: string
  input: GenerationJobView['inputs'][number]
}) {
  const { label, value } = inputLines(input)
  const link = input.name?.match(/^https?:\/\//) ? input.name : null

  return (
    <li className="flex flex-col gap-1">
      <span className="text-cap text-ink-3">{label}</span>
      {input.previewable && (
        <InputMedia kind={input.kind} src={inputFileUrl(jobId, input.ref)} />
      )}
      {link ? (
        <a
          className="font-mono text-mono-sm break-all text-accent-hi hover:underline"
          href={link}
          rel="noreferrer"
          target="_blank"
        >
          {value}
        </a>
      ) : (
        <span className="font-mono text-mono-sm break-all text-ink-2">
          {value}
        </span>
      )}
    </li>
  )
}

/** What a row opens to: the error, inputs, request, details and chain. */
export function JobDetail({
  job,
  className,
}: {
  job: GenerationJobView
  className?: string
}) {
  const sent = job.submittedAt !== null
  const details = [
    ['Job', job.id],
    [
      'Estimate',
      job.estimatedCostUsd === null ? '—' : formatUsd(job.estimatedCostUsd),
    ],
    ['Submitted', timestamp(job.submittedAt)],
    ['Finished', timestamp(job.completedAt)],
  ]

  return (
    <div className={cns('flex flex-col gap-4 text-left', className)}>
      {job.error && (
        <ErrorNote lead="Error.">
          <span className="break-words">{job.error}</span>
        </ErrorNote>
      )}
      <div className="grid gap-5 lg:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-2">
          <Heading>Inputs</Heading>
          {job.inputs.length > 0 ? (
            <ul aria-label="Inputs" className="flex flex-col gap-3">
              {job.inputs.map(input => (
                <Input key={input.ref} jobId={job.id} input={input} />
              ))}
            </ul>
          ) : (
            <p className="text-cap text-ink-3">
              None. This job only took a prompt.
            </p>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <Heading>{sent ? 'Request sent' : 'Request'}</Heading>
          {!sent && <p className="text-cap text-ink-3">Not sent to MuAPI.</p>}
          {job.body && (
            <pre className="overflow-x-auto rounded-md border border-line bg-surface px-3 py-2 font-mono text-mono-sm break-all whitespace-pre-wrap text-ink-2">
              {JSON.stringify({ model: job.model, body: job.body }, null, 2)}
            </pre>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <Heading>Details</Heading>
          <dl className="flex flex-col gap-2">
            {details.map(([term, value]) => (
              <div
                key={term}
                className="flex items-baseline justify-between gap-3"
              >
                <dt className="text-cap text-ink-3">{term}</dt>
                <dd className="min-w-0 font-mono text-mono-sm break-all text-ink-2 tabular-nums">
                  {value}
                </dd>
              </div>
            ))}
          </dl>
          {job.muapiRequestId && (
            <a
              className="inline-flex items-center gap-1 self-start text-cap text-accent-hi hover:underline"
              href={muapiUrl(job.muapiRequestId)}
              rel="noreferrer"
              target="_blank"
            >
              View on MuAPI
              <Icon name="external" size={12} />
            </a>
          )}
          {job.costNote && (
            <p className="text-cap text-ink-3">{job.costNote}</p>
          )}
          {job.outputs.length > 1 && (
            <ul aria-label="Results" className="flex flex-col gap-1">
              {job.outputs.map(output => (
                <li key={output.publicUrl}>
                  <a
                    className="font-mono text-mono-sm break-all text-accent-hi hover:underline"
                    href={output.publicUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {shortUrl(output.publicUrl)}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {job.chainId && <Chain jobId={job.id} />}
    </div>
  )
}
