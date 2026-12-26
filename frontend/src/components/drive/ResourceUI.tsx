import type { ReactNode } from 'react'
import { AlertCircle, Check, FileImage, FileText, FileVideo, Folder, type LucideIcon } from 'lucide-react'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { getPreviewKind } from '@/lib/preview'
import { cn } from '@/lib/utils'
import './resources.css'

const DEFAULT_RESOURCE_ROWS = 3
const MAX_RESOURCE_ROWS = 8
const TRASH_ACTION_BONE_WIDTH = 40
const RESOURCE_ACTION_BONE_WIDTH = 94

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
        {Boolean(children) && <p className="folio-resource-meta">{children}</p>}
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

export function ResourceLoading({ label, trash = false, count = DEFAULT_RESOURCE_ROWS }: { label: string; trash?: boolean; count?: number }) {
  return <LoadingRegion label={label}>
    {Array.from({ length: Math.min(count, MAX_RESOURCE_ROWS) }, (_slot, index) => (
      <div key={index} className={cn('folio-resource-row', trash && 'folio-trash-row')}>
        <div className="folio-resource-label">
          {trash && <span className="grid w-7 shrink-0 place-items-center"><Bone w={16} h={16} /></span>}
          <div className="folio-resource-label w-full"><Bone w={40} h={40} /><Lines /></div>
        </div>
        {trash && <div className="folio-resource-meta"><Bone w="63%" h={13} /></div>}
        <div className="folio-resource-actions"><Bone w={84} h={32} /><Bone w={trash ? TRASH_ACTION_BONE_WIDTH : RESOURCE_ACTION_BONE_WIDTH} h={36} /></div>
      </div>
    ))}
  </LoadingRegion>
}

export function ResourceState({ icon: Icon, title, description, pending, error, onRetry }: {
  icon: LucideIcon; title: string; description?: string; pending?: boolean; error?: boolean; onRetry?: () => void
}) {
  if (pending) return <ResourceLoading label={title} />
  return <div className="folio-resource-state">
    <div role={error ? 'alert' : undefined}>
      <Icon size={26} aria-hidden="true" />
      <p className="font-semibold">{title}</p>
      {description !== undefined && description !== '' && <p className="text-sm text-dim">{description}</p>}
    </div>
    {onRetry && <Button type="button" variant="outline" size="sm" onClick={onRetry}>Try again</Button>}
  </div>
}
