'use client'

import { Avatar, Badge, Button, Combobox, Icon, useToast } from '@lilnas/ui'
import { useState } from 'react'

import type { GenerationSettingsResponse, MemberInfo } from 'src/api/api.types'
import { useUpdateGenerationSettings } from 'src/queries/useGeneration'

import {
  addedIds,
  initials,
  type Person,
  toPerson,
  withoutUser,
  withUser,
} from './people'
import { ErrorNote, SectionCard } from './shared'

function PersonRow({
  person,
  owner,
  disabled,
  onRemove,
}: {
  person: Person
  owner?: boolean
  disabled?: boolean
  onRemove?: () => void
}) {
  return (
    <li className="flex items-center gap-3 border-b border-line-soft py-3 first:pt-0 last:border-b-0">
      <Avatar
        aria-hidden
        initials={initials(person.name)}
        self={owner}
        size={32}
        src={person.avatarUrl ?? undefined}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[13.5px] font-medium">
          {person.name}
        </span>
        {person.username && (
          <span className="truncate font-mono text-mono-sm text-ink-3">
            @{person.username}
          </span>
        )}
      </div>
      {owner ? (
        <div className="flex shrink-0 items-center gap-3">
          <span className="flex items-center gap-1.5 text-cap text-ink-3 max-sm:hidden">
            <Icon name="lock" size={12} />
            Set in the server’s configuration
          </span>
          <Badge tone="accent">Owner</Badge>
        </div>
      ) : (
        <Button
          aria-label={`Remove ${person.name}`}
          disabled={disabled}
          icon="x"
          size="sm"
          onClick={onRemove}
        >
          Remove
        </Button>
      )}
    </li>
  )
}

export function AccessSection({
  settings,
  members,
  membersFailed,
}: {
  settings: GenerationSettingsResponse
  members: MemberInfo[] | undefined
  membersFailed: boolean
}) {
  const update = useUpdateGenerationSettings()
  const toast = useToast()
  const [picking, setPicking] = useState(false)

  const known = members ?? []
  const added = addedIds(settings)
  const listed = new Set([...settings.ownerUserIds, ...added])

  const save = (allowedUserIds: string[], title: string) =>
    update.mutate(
      { allowedUserIds },
      { onSuccess: () => toast.show({ title, tone: 'ok' }) },
    )

  const add = (id: string) => {
    setPicking(false)
    save(
      withUser(settings.allowedUserIds, id),
      `Access granted to ${toPerson(id, known).name}`,
    )
  }

  const items = known.map(member => ({
    value: member.id,
    // The label is what the picker searches: both names.
    label: `${member.displayName} @${member.username}`,
    disabled: listed.has(member.id),
  }))

  return (
    <SectionCard
      subtitle="People who may ask the bot for images and video."
      title="Access"
    >
      <ul aria-label="People with access" className="flex flex-col">
        {settings.ownerUserIds.map(id => (
          <PersonRow key={id} owner person={toPerson(id, known)} />
        ))}
        {added.map(id => {
          const person = toPerson(id, known)

          return (
            <PersonRow
              key={id}
              disabled={update.isPending}
              person={person}
              onRemove={() =>
                save(
                  withoutUser(settings.allowedUserIds, id),
                  `Removed ${person.name}’s access`,
                )
              }
            />
          )
        })}
      </ul>
      {added.length === 0 && (
        <p className="border-t border-line-soft pt-3 text-sm text-ink-3">
          No one else can generate yet. Add someone and they can ask in Discord.
        </p>
      )}

      {picking ? (
        <div className="flex max-w-[560px] flex-col gap-1.5">
          <span aria-hidden className="text-sm font-medium text-ink-2">
            Add a person
          </span>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Combobox
                disabled={!members}
                emptyText="No member matches"
                items={items}
                label="Add a person"
                placeholder={members ? 'Pick a member' : 'Loading members…'}
                renderItem={item => {
                  const person = toPerson(item.value, known)

                  return (
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Avatar
                        aria-hidden
                        initials={initials(person.name)}
                        src={person.avatarUrl ?? undefined}
                      />
                      <span className="truncate text-[13.5px]">
                        {person.name}
                      </span>
                      <span className="truncate font-mono text-mono-sm text-ink-3">
                        @{person.username}
                      </span>
                      {item.disabled && (
                        <Badge className="ml-auto" tone="mute">
                          On the list
                        </Badge>
                      )}
                    </span>
                  )
                }}
                value={null}
                onValueChange={id => {
                  if (id && !listed.has(id)) add(id)
                }}
              />
            </div>
            <Button variant="ghost" onClick={() => setPicking(false)}>
              Close
            </Button>
          </div>
          <p className="text-xs text-ink-3">
            Search by display name or username.
          </p>
        </div>
      ) : (
        <Button
          className="self-start max-sm:self-stretch"
          disabled={update.isPending}
          icon="plus"
          onClick={() => setPicking(true)}
        >
          Add a person
        </Button>
      )}

      {membersFailed && (
        <ErrorNote lead="Couldn’t load the server’s members.">
          People show as ids until the bot’s API answers. Reload the page to try
          again.
        </ErrorNote>
      )}
      {update.error && (
        <ErrorNote lead="Couldn’t change access.">
          {update.error.message}
        </ErrorNote>
      )}
    </SectionCard>
  )
}
