'use client'

import { Badge, Button, Icon, Note, Select, useToast } from '@lilnas/ui'
import { cns } from '@lilnas/utils/cns'
import { useId, useState } from 'react'

import { ApiRequestError } from 'src/api/api.client'
import type {
  GenerationModelOption,
  GenerationSettingsResponse,
} from 'src/api/api.types'
import { TASK_TYPES, type TaskType } from 'src/generation/generation.types'
import { formatUsd } from 'src/generation/money'
import {
  useGenerationModels,
  useUpdateGenerationSettings,
} from 'src/queries/useGeneration'

import { TASK_LABELS } from './format'
import { ErrorNote, SectionCard } from './shared'

/** MuAPI's base price; "from" when the request changes it. */
export function modelPrice(model: GenerationModelOption): string {
  const price = formatUsd(model.costUsd)
  return model.dynamicPricing ? `from ${price}` : price
}

function ModelLine({
  name,
  model,
}: {
  name: string
  model: GenerationModelOption | undefined
}) {
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-left">
      <span className="truncate font-mono text-mono">{name}</span>
      {model && (
        <span className="font-mono text-mono-sm whitespace-nowrap text-ink-3 tabular-nums">
          {modelPrice(model)}
        </span>
      )}
    </span>
  )
}

function ModelPicker({
  taskType,
  saved,
}: {
  taskType: TaskType
  saved: string
}) {
  const { data, error, refetch } = useGenerationModels(taskType)
  const update = useUpdateGenerationSettings()
  const toast = useToast()
  const [open, setOpen] = useState(false)
  const id = useId()

  const label = TASK_LABELS[taskType]
  const models = data ?? []
  // Only a catalog that loaded can say a model has left it.
  const missing = data !== undefined && !data.some(m => m.name === saved)
  const value =
    (update.isPending && update.variables?.defaultModels?.[taskType]) || saved
  const issue =
    update.error instanceof ApiRequestError
      ? update.error.issues.find(i => i.path === `defaultModels.${taskType}`)
          ?.message
      : undefined
  const failure = issue ?? update.error?.message

  const pick = (name: string) =>
    update.mutate(
      { defaultModels: { [taskType]: name } },
      {
        onSuccess: () => toast.show({ title: 'Default saved', tone: 'ok' }),
      },
    )

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-sm font-medium text-ink-2" id={`${id}-label`}>
        {label}
      </span>
      <Select.Root
        disabled={!data || update.isPending}
        items={Object.fromEntries(models.map(m => [m.name, m.name]))}
        open={open}
        value={value}
        onOpenChange={setOpen}
        onValueChange={next => {
          if (typeof next === 'string') pick(next)
        }}
      >
        <Select.Trigger
          aria-describedby={failure ? `${id}-error` : undefined}
          aria-invalid={failure ? true : undefined}
          aria-labelledby={`${id}-label`}
          className={cns(
            'h-auto items-start py-2.5 aria-invalid:border-bad',
            missing && 'border-warn',
          )}
        >
          <Select.Value className="flex min-w-0 flex-1 whitespace-normal">
            {(selected: string) => (
              <>
                <ModelLine
                  model={models.find(m => m.name === selected)}
                  name={selected}
                />
                {missing && <Badge tone="warn">Not in the catalog</Badge>}
              </>
            )}
          </Select.Value>
        </Select.Trigger>
        <Select.Popup>
          {missing && (
            <Select.Item disabled value={saved}>
              <span className="font-mono text-mono">{saved}</span>
            </Select.Item>
          )}
          {models.map(model => (
            <Select.Item
              key={model.name}
              className="py-2 [&>*:first-child]:flex"
              value={model.name}
            >
              <ModelLine model={model} name={model.name} />
            </Select.Item>
          ))}
        </Select.Popup>
      </Select.Root>
      {failure && (
        <p className="text-cap text-bad" id={`${id}-error`} role="alert">
          {failure}
        </p>
      )}
      {error && !data && (
        <div className="flex flex-col items-start gap-2">
          <ErrorNote lead="Couldn’t load the models.">
            MuAPI didn’t answer. The saved default still applies.
          </ErrorNote>
          <Button icon="refresh" size="sm" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      )}
      {missing && (
        <div className="mt-1 flex flex-col items-start gap-2">
          <Note
            className="w-full"
            icon={<Icon name="alert" />}
            lead={`${saved} is no longer in MuAPI’s catalog.`}
            tone="warn"
          >
            Pick another for {label.toLowerCase()}.
          </Note>
          <Button size="sm" onClick={() => setOpen(true)}>
            Pick another
          </Button>
        </div>
      )}
    </div>
  )
}

export function ModelsSection({
  settings,
}: {
  settings: GenerationSettingsResponse
}) {
  return (
    <SectionCard
      subtitle="Used when a request names no model. Picking one saves it. Prices are MuAPI’s base prices."
      title="Default models"
    >
      <div className="grid items-start gap-4 sm:grid-cols-2">
        {TASK_TYPES.map(taskType => (
          <ModelPicker
            key={taskType}
            saved={settings.defaultModels[taskType]}
            taskType={taskType}
          />
        ))}
      </div>
    </SectionCard>
  )
}
