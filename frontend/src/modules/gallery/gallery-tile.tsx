import { Star } from 'lucide-react'
import { memo } from 'react'
import { FileCover } from '@/components/drive/FileCover'
import { GALLERY_SELECTION_LIMIT } from '@/lib/gallery'
import type { TimelineItem } from '@/lib/gallery-virtualization'

const GalleryCover = memo(FileCover)

export const GalleryTile = memo(function GalleryTile({ item, index, checked, atLimit, onPreview, onToggle }: {
  item: TimelineItem
  index: number
  checked: boolean
  atLimit: boolean
  onPreview: (id: string) => void
  onToggle: (id: string, shiftKey: boolean) => void
}) {
  const { file, video } = item
  return (
    <article className="gallery-item" data-selected={checked || undefined} data-gallery-item={file.id} data-gallery-index={index}>
      <button type="button" className="gallery-open" data-gallery-control="open"
        title={`${file.name} — ${item.label}`} aria-label={`Preview ${video ? 'video' : 'photo'}: ${file.name}`}
        onClick={() => onPreview(file.id)}>
        <span className="gallery-tile">
          <GalleryCover file={file} />
          {video && <span className="gallery-badge" aria-hidden="true">Video</span>}
          {file.starred && <span className="gallery-star" aria-hidden="true"><Star size={14} fill="currentColor" /></span>}
        </span>
        <span className="gallery-name" title={file.name}>{file.name}</span>
      </button>
      <input type="checkbox" className="gallery-select" data-gallery-control="select" checked={checked} disabled={!checked && atLimit}
        aria-label={`Select ${file.name}`} title={!checked && atLimit ? `Selection is limited to ${GALLERY_SELECTION_LIMIT} items` : undefined}
        onChange={(event) => onToggle(file.id, 'shiftKey' in event.nativeEvent && event.nativeEvent.shiftKey === true)} />
    </article>
  )
})
