import { Card, Icon, Note } from '@lilnas/ui'
import { cns } from '@lilnas/utils/cns'
import type { ReactNode } from 'react'

export function SectionCard({
  title,
  subtitle,
  children,
}: {
  title: string
  subtitle?: string
  children: ReactNode
}) {
  return (
    <Card>
      <section aria-label={title} className="flex flex-col gap-4">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-h3">{title}</h2>
          {subtitle && <p className="text-cap text-ink-3">{subtitle}</p>}
        </div>
        {children}
      </section>
    </Card>
  )
}

export function ErrorNote({
  lead,
  children,
  className,
}: {
  lead: string
  children?: ReactNode
  className?: string
}) {
  return (
    <Note
      className={cns('w-full', className)}
      icon={<Icon name="alert" />}
      lead={lead}
      tone="bad"
    >
      {children}
    </Note>
  )
}
