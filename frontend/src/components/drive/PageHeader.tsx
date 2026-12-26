import type { ReactNode } from 'react'

type PageHeaderProps = { title: ReactNode; description?: ReactNode; actions?: ReactNode }

export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <header className="folio-hero">
      <div className="min-w-0 max-w-full">
        <h1 className="folio-title">{title}</h1>
        {Boolean(description) ? <p className="mt-2 text-sm text-dim">{description}</p> : description}
      </div>
      {Boolean(actions) ? <div className="folio-actions">{actions}</div> : actions}
    </header>
  )
}
