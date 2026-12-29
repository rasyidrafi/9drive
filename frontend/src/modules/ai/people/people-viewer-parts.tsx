import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { apiBlob } from '@/lib/api'
import { cn } from '@/lib/utils'
import type { Face } from './api'
import { faceStateText, plural } from './people-format'
import Thumbnail from './thumbnail'

export function ReducedPhotoPreview({ fileId, alt }: { fileId: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    apiBlob(`/files/${encodeURIComponent(fileId)}/thumbnail`, { signal: controller.signal })
      .then((blob) => {
        if (controller.signal.aborted) return
        url = URL.createObjectURL(blob)
        setSrc(url)
      })
      .catch(() => { if (!controller.signal.aborted) setSrc('') })
    return () => {
      controller.abort()
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [fileId])

  if (src === null) return <Skeleton variant="preview" label="Loading thumbnail…" />
  if (src === '') return <p role="alert" className="p-6 text-sm text-danger">Unable to preview this photo.</p>
  return (
    <span className="relative block">
      <img src={src} alt={alt} className="max-h-[62dvh] max-w-full object-contain" />
      <span className="absolute bottom-2 rounded-md bg-black/75 px-3 py-2 text-sm text-white" role="status">Thumbnail only · Original preview unavailable</span>
    </span>
  )
}

export function PhotoViewerHeader({ title, index, total, faceCount, onClose }: {
  title: string; index: number; total: number; faceCount: number; onClose: () => void
}) {
  return (
    <div className="mb-3 flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 id="people-photo-title" className="truncate text-lg font-semibold">{title}</h2>
        <p className="text-sm text-dim" aria-live="polite">
          {index + 1} of {total}{faceCount > 0 ? ` · ${plural(faceCount, 'face')} in this photo` : ''}
        </p>
      </div>
      <Button type="button" variant="ghost" size="icon" aria-label="Close photo" onClick={onClose}>
        <X size={18} aria-hidden="true" />
      </Button>
    </div>
  )
}

export function PhotoViewerFaceList({ faces, selectedIds, onToggleFace }: {
  faces: Face[]; selectedIds: ReadonlySet<string>; onToggleFace: (faceId: string) => void
}) {
  return (
    <ul className="flex flex-wrap gap-3">
      {faces.map((face) => {
        const selected = selectedIds.has(face.id)
        const stateText = faceStateText(face)
        return (
          <li key={face.id}>
            <button type="button" aria-pressed={selected} aria-label={`${selected ? 'Deselect' : 'Select'} face — ${stateText}`} onClick={() => onToggleFace(face.id)}
              className={cn('block overflow-hidden rounded-lg ring-offset-2 ring-offset-surface', selected && 'ring-2 ring-accent')}>
              <span className="block size-20"><Thumbnail id={face.id} alt="" ignored={face.ignored === true} className="size-full" /></span>
            </button>
            <span className="mt-1 block max-w-20 truncate text-[11px] text-dim" title={stateText}>{stateText}</span>
          </li>
        )
      })}
    </ul>
  )
}

export function PhotoViewerNav({ index, total, onPrevious, onNext }: {
  index: number; total: number; onPrevious: () => void; onNext: () => void
}) {
  if (total <= 1) return null
  return (
    <div className="mt-4 flex items-center justify-between gap-3">
      <Button type="button" variant="outline" size="icon" aria-label="Previous photo" onClick={onPrevious}>
        <ChevronLeft size={18} aria-hidden="true" />
      </Button>
      <span className="text-sm text-dim tabular-nums">{index + 1} / {total}</span>
      <Button type="button" variant="outline" size="icon" aria-label="Next photo" onClick={onNext}>
        <ChevronRight size={18} aria-hidden="true" />
      </Button>
    </div>
  )
}
