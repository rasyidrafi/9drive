import { ChevronDown, FileImage, RefreshCw } from 'lucide-react'
import { createContext, type ReactNode, useContext, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import './detail.css'
import './settings-subtabs.css'

type RefreshContextValue = {
  scope: string
  target: HTMLDivElement | null
  setTarget: (target: HTMLDivElement | null) => void
}
const RefreshContext = createContext<RefreshContextValue | null>(null)

export function SettingsRefreshScope({ scope, children }: { scope: string; children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null)
  const value = useMemo(() => ({ scope, target, setTarget }), [scope, target])
  return <RefreshContext.Provider value={value}>{children}</RefreshContext.Provider>
}

export function SettingsDetailHeader({
  title,
  description,
  id,
  actions,
}: {
  title: string
  description?: string
  id?: string
  actions?: ReactNode
}) {
  const context = useContext(RefreshContext)
  return (
    <div className="settings-detail-header">
      <div className="settings-detail-heading">
        <h3 id={id}>{title}</h3>
        {Boolean(description) && <p className="storage-meta">{description}</p>}
      </div>
      {(Boolean(actions) || context !== null) && (
        <div className="settings-detail-header-actions" ref={context?.setTarget}>
          {actions}
        </div>
      )}
    </div>
  )
}

type RefreshButtonProps = { onClick: () => void; disabled?: boolean; busy?: boolean }

export function SettingsRefreshButton({ onClick, disabled = false, busy = false }: RefreshButtonProps) {
  return <Button type="button" size="sm" variant="outline" onClick={onClick} disabled={disabled} aria-busy={busy} loading={busy}>
    <RefreshCw size={16} aria-hidden="true" />Refresh
  </Button>
}

export function SettingsRefresh({ scope, ...props }: RefreshButtonProps & { scope: string }) {
  const context = useContext(RefreshContext)
  const button = <SettingsRefreshButton {...props} />
  if (!context) return button
  return context.scope === scope && context.target ? createPortal(button, context.target) : null
}

export function SettingsFormActions({ children }: { children: ReactNode }) {
  return <div className="settings-form-actions flex flex-wrap justify-end gap-2 py-3">{children}</div>
}

export function SettingsTabs<T extends string>({
  label,
  items,
  value,
  href,
}: {
  label: string
  items: readonly { id: T; label: string }[]
  value: T
  href: (id: T) => string
}) {
  return (
    <nav aria-label={label} className="settings-detail-tabs">
      {items.map((item) => (
        <Link
          key={item.id}
          to={href(item.id)}
          aria-current={item.id === value ? 'page' : undefined}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  )
}

export function SettingsSubtabs<T extends string>({ label, value, items, href, onReselect }: {
  label: string
  value: T
  items: readonly { id: T; label: string; count?: number }[]
  href: (id: T) => string
  onReselect?: () => void
}) {
  return <nav aria-label={label} className="settings-subtabs">
    {items.map(({ id, label: itemLabel, count }) => <Link key={id} to={href(id)}
      aria-current={id === value ? 'page' : undefined} onClick={id === value ? onReselect : undefined}>
      {itemLabel}
      {count !== undefined && count > 0 && <span>{count}</span>}
    </Link>)}
  </nav>
}

export function SettingsFileThumbnail({ fileId }: { fileId: string }) {
  return (
    <span className="settings-file-thumbnail" aria-hidden="true">
      <PrivateThumbnail
        path={`/files/${encodeURIComponent(fileId)}/thumbnail`}
        alt=""
        fallback={<FileImage size={18} />}
      />
    </span>
  )
}

export function SettingsJobCounts({ children }: { children: ReactNode }) {
  return (
    <details className="settings-job-counts">
      <summary>Job counts</summary>
      <div>{children}</div>
    </details>
  )
}

export function SettingsJobRow({
  fileId,
  file,
  task,
  status,
  tone,
  note,
  children,
}: {
  fileId: string
  file: string
  task: string
  status: string
  tone?: string
  note?: ReactNode
  children: ReactNode
}) {
  return (
    <li className="settings-job-row" data-file-id={fileId}>
      <details>
        <summary>
          <span className="settings-job-file">
            <SettingsFileThumbnail fileId={fileId} />
            <span>
              {file}
              {Boolean(note) ? <small className="settings-job-notice">{note}</small> : note}
            </span>
          </span>
          <span className="settings-job-task">{task}</span>
          <span className="settings-job-status" data-status={tone}>
            {status}
          </span>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <div className="settings-job-details">{children}</div>
      </details>
    </li>
  )
}
