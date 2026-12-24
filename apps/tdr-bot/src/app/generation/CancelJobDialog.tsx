'use client'

import { ConfirmDialog, useToast } from '@lilnas/ui'

import type { GenerationJobView } from 'src/api/api.types'
import {
  useCancelGenerationJob,
  useGenerationJob,
} from 'src/queries/useGeneration'

import { cancelCopy } from './format'

export function CancelJobDialog({
  job,
  onClose,
}: {
  job: GenerationJobView | null
  onClose: () => void
}) {
  const cancel = useCancelGenerationJob()
  const toast = useToast()
  const detail = useGenerationJob(job?.chainId ? job.id : null)
  // A cached chain can predate a step being sent, so wait for a fresh read.
  const steps =
    detail.isFetchedAfterMount && !detail.error ? detail.data?.chain : undefined
  const copy = job ? cancelCopy(job, steps) : null

  const close = () => {
    cancel.reset()
    onClose()
  }

  const confirm = () => {
    if (!job) return
    cancel.mutate(job.id, {
      onSuccess: () => {
        toast.show({ title: 'Job cancelled', tone: 'ok' })
        close()
      },
    })
  }

  return (
    <ConfirmDialog
      body={
        <>
          {copy?.body}
          {cancel.error && (
            <span className="mt-2 block text-bad" role="alert">
              {cancel.error.message}
            </span>
          )}
        </>
      }
      cancelLabel="Keep it"
      confirmLabel="Cancel job"
      open={!!job}
      pending={cancel.isPending}
      title={copy?.title ?? ''}
      onConfirm={confirm}
      onOpenChange={next => {
        if (!next) close()
      }}
    />
  )
}
