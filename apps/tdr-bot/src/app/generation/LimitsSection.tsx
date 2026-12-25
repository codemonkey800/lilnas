'use client'

import {
  Button,
  ConfirmDialog,
  Field,
  Icon,
  Input,
  StatusDot,
  useToast,
} from '@lilnas/ui'
import { cns } from '@lilnas/utils/cns'
import { type FormEvent, useState } from 'react'

import { ApiRequestError } from 'src/api/api.client'
import type { GenerationSettingsResponse } from 'src/api/api.types'
import { formatUsd } from 'src/generation/money'
import { useUpdateGenerationSettings } from 'src/queries/useGeneration'

import {
  buildLimitsPatch,
  DEFAULT_LIMITS,
  isDirty,
  LIMIT_KEYS,
  type LimitErrors,
  type LimitKey,
  type LimitsDraft,
  toDraft,
  validateLimits,
} from './limits'
import { ErrorNote, SectionCard } from './shared'

const FIELDS: Record<LimitKey, { label: string; hint: string }> = {
  autoRunMaxUsd: {
    label: 'Auto-run threshold (USD)',
    hint: `Default ${formatUsd(DEFAULT_LIMITS.autoRunMaxUsd)}. A job under this starts at once; anything else asks first.`,
  },
  dailyCapUsd: {
    label: 'Cap per person, per 24 hours (USD)',
    hint: `Default ${formatUsd(DEFAULT_LIMITS.dailyCapUsd)}. Counted over the last 24 hours, not the calendar day.`,
  },
  maxConcurrentPerUser: {
    label: 'Jobs in flight per person',
    hint: `Default ${DEFAULT_LIMITS.maxConcurrentPerUser}.`,
  },
  maxConcurrentTotal: {
    label: 'Jobs in flight overall',
    hint: `Default ${DEFAULT_LIMITS.maxConcurrentTotal}.`,
  },
}

type SaveStatus = 'clean' | 'dirty' | 'saving' | 'saved' | 'error'

function formatSavedAt(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** The line beside Save, in the tones the Settings page uses. */
function SaveStatusLine({
  status,
  savedAt,
}: {
  status: SaveStatus
  savedAt: string
}) {
  const savedText = `Saved ${formatSavedAt(savedAt)}`
  const states: Record<
    SaveStatus,
    { tone: string; text: string; dot?: 'warn'; icon?: 'check' | 'alert' }
  > = {
    clean: { tone: 'text-ink-3', text: savedText },
    dirty: { tone: 'text-warn', text: 'Unsaved changes', dot: 'warn' },
    saving: { tone: 'text-ink-3', text: 'Saving…' },
    saved: { tone: 'text-ok', text: savedText, icon: 'check' },
    error: {
      tone: 'text-bad',
      text: 'Can’t save — fix the highlighted field',
      icon: 'alert',
    },
  }
  const { tone, text, dot, icon } = states[status]

  return (
    <span
      className={cns(
        'inline-flex items-center gap-1.5 text-cap sm:ml-auto',
        tone,
      )}
      role="status"
    >
      {dot && <StatusDot tone={dot} />}
      {icon && <Icon name={icon} size={14} />}
      {text}
    </span>
  )
}

function serverErrors(error: Error | null): LimitErrors {
  const errors: LimitErrors = {}
  if (!(error instanceof ApiRequestError)) return errors
  for (const key of LIMIT_KEYS) {
    const issue = error.issues.find(i => i.path === key)
    if (issue) errors[key] = issue.message
  }
  return errors
}

export function LimitsSection({
  settings,
}: {
  settings: GenerationSettingsResponse
}) {
  const update = useUpdateGenerationSettings()
  const toast = useToast()
  // Only the fields typed in: the rest follow the settings as they change.
  const [edits, setEdits] = useState<Partial<LimitsDraft>>({})
  const [invalid, setInvalid] = useState<LimitErrors>({})
  const [justSaved, setJustSaved] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)

  const draft: LimitsDraft = { ...toDraft(settings), ...edits }
  const dirty = isDirty(draft, settings)
  const saving = update.isPending
  const errors = { ...serverErrors(update.error), ...invalid }
  const fieldFailed = Object.keys(errors).length > 0

  const edit = (key: LimitKey, value: string) => {
    setEdits({ ...edits, [key]: value })
    setInvalid({})
    setJustSaved(false)
    update.reset()
  }

  const written = (title: string) => () => {
    setEdits({})
    setInvalid({})
    setJustSaved(true)
    toast.show({ title, tone: 'ok' })
  }

  const save = (event: FormEvent) => {
    event.preventDefault()
    if (!dirty || saving) return

    const found = validateLimits(draft)
    setInvalid(found)
    if (Object.keys(found).length > 0) return

    update.mutate(buildLimitsPatch(draft, settings), {
      onSuccess: written('Limits saved'),
    })
  }

  const reset = () => {
    update.mutate(DEFAULT_LIMITS, {
      onSuccess: written('Limits reset to the defaults'),
      onSettled: () => setConfirmOpen(false),
    })
  }

  const status: SaveStatus = saving
    ? 'saving'
    : fieldFailed
      ? 'error'
      : dirty
        ? 'dirty'
        : justSaved
          ? 'saved'
          : 'clean'

  return (
    <SectionCard
      subtitle="What one request, one person and the whole bot may spend. Owners have no cap or job limit."
      title="Limits"
    >
      <form className="flex flex-col gap-5" noValidate onSubmit={save}>
        <div className="grid items-start gap-4 sm:grid-cols-2">
          {LIMIT_KEYS.map(key => (
            <Field
              key={key}
              error={errors[key]}
              hint={FIELDS[key].hint}
              label={FIELDS[key].label}
            >
              <Input
                disabled={saving}
                inputMode={key.startsWith('max') ? 'numeric' : 'decimal'}
                mono
                value={draft[key]}
                onChange={e => edit(key, e.target.value)}
              />
            </Field>
          ))}
        </div>

        {update.error && !fieldFailed && (
          <ErrorNote lead="Couldn’t save the limits.">
            {update.error.message}
          </ErrorNote>
        )}

        <div className="flex gap-3 max-sm:flex-col sm:items-center">
          <div className="flex gap-3">
            <Button
              className="max-sm:flex-1"
              disabled={!dirty || saving}
              loading={saving}
              type="submit"
              variant="accent"
            >
              {saving ? 'Saving…' : 'Save'}
            </Button>
            <Button
              className="max-sm:flex-1"
              disabled={saving}
              onClick={() => setConfirmOpen(true)}
            >
              Reset to defaults
            </Button>
          </div>
          <SaveStatusLine savedAt={settings.updatedAt} status={status} />
        </div>
      </form>

      <ConfirmDialog
        body={`Auto-run under ${formatUsd(DEFAULT_LIMITS.autoRunMaxUsd)}, a cap of ${formatUsd(DEFAULT_LIMITS.dailyCapUsd)} per person, ${DEFAULT_LIMITS.maxConcurrentPerUser} jobs in flight per person and ${DEFAULT_LIMITS.maxConcurrentTotal} overall replace the current limits.`}
        cancelLabel="Keep my limits"
        confirmLabel="Reset limits"
        open={confirmOpen}
        pending={saving}
        title="Reset limits to the defaults?"
        onConfirm={reset}
        onOpenChange={setConfirmOpen}
      />
    </SectionCard>
  )
}
