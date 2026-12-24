import type { ReactNode } from 'react'
import { AlertCircle, Check, FileImage, FileText, FileVideo, Folder, LoaderCircle, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { getPreviewKind } from '@/lib/preview'
import { cn } from '@/lib/utils'
import './folio-resources.css'

export function ResourceLabel({ name, mimeType, folder, children }: {
  name: string; mimeType?: string; folder?: boolean; children?: ReactNode
}) {
  const kind = getPreviewKind(mimeType)
  const Icon = folder ? Folder : kind === 'image' ? FileImage : kind === 'video' ? FileVideo : FileText
  return (
    <div className="folio-resource-label">
      <span className="folio-resource-icon"><Icon aria-hidden="true" size={18} /></span>
      <div className="min-w-0">
        <p className="folio-resource-name" title={name}>{name}</p>
        {children && <p className="folio-resource-meta">{children}</p>}
      </div>
    </div>
  )
}

export function ResourceNotice({ error, children }: { error?: boolean; children: ReactNode }) {
  const Icon = error ? AlertCircle : Check
  return <p className={cn('folio-resource-notice', error && 'is-error')} role={error ? 'alert' : 'status'}>
    <Icon size={16} aria-hidden="true" />{children}
  </p>
}

export function ResourceState({ icon: Icon, title, description, pending, error, onRetry }: {
  icon: LucideIcon; title: string; description?: string; pending?: boolean; error?: boolean; onRetry?: () => void
}) {
  return <div className="folio-resource-state">
    <div role={error ? 'alert' : pending ? 'status' : undefined}>
      {pending ? <LoaderCircle className="animate-spin" size={26} aria-hidden="true" /> : <Icon size={26} aria-hidden="true" />}
      <p className="font-semibold">{title}</p>
      {description && <p className="text-sm text-dim">{description}</p>}
    </div>
    {onRetry && <Button type="button" variant="outline" size="sm" onClick={onRetry}>Try again</Button>}
  </div>
}
