import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { useRef } from 'react'
import { filmstripIndices } from '@/lib/media-viewer'
import { FileCover } from './FileCover'
import { FileDetails } from './FileDetailsDrawer'
import type { MediaViewerController } from './media-viewer-controller'
import { useRailCenter } from './media-viewer-navigation'

type ViewerProps = { viewer: MediaViewerController }

export function MediaViewerNav({ viewer }: ViewerProps) {
  if (!viewer.multiple || viewer.editingNow) return null
  return (
    <>
      <button
        type="button"
        className="media-prev"
        aria-label="Previous item"
        aria-keyshortcuts="Shift+P"
        title="Previous item (Shift+P)"
        disabled={!viewer.index}
        onClick={() => viewer.move(-1)}
      >
        <ChevronLeft />
      </button>
      <button
        type="button"
        className="media-next"
        aria-label="Next item"
        aria-keyshortcuts="Shift+N"
        title="Next item (Shift+N)"
        disabled={viewer.last && !viewer.hasMore}
        onClick={() => viewer.move(1)}
      >
        <ChevronRight />
      </button>
    </>
  )
}

export function MediaViewerRail({ viewer, pending = false }: ViewerProps & { pending?: boolean }) {
  const strip = useRef<HTMLDivElement>(null)
  useRailCenter({
    rail: strip,
    fileId: viewer.file.id,
    count: viewer.count,
    index: viewer.index,
    editingNow: viewer.editingNow,
  })
  return (
    <div className="media-rail" hidden={!pending && viewer.editingNow}>
      {viewer.multiple && (
        <div className="media-strip" ref={strip} role="group" aria-label="Media thumbnails">
          {filmstripIndices({ index: viewer.index, count: viewer.count }).map((position) => {
            if (pending) return <button type="button" key={position} disabled aria-hidden="true" aria-current={viewer.index === position} className="media-strip-placeholder" />
            const thumb = viewer.availableAt ? viewer.availableAt(position) : viewer.fileAt(position)
            if (!thumb) return null
            return (
              <button
                type="button"
                key={thumb.id}
                title={thumb.name}
                aria-label={`View ${thumb.name}`}
                aria-current={viewer.index === position}
                onClick={() => viewer.choose(position)}
              >
                <FileCover file={thumb} suppressThumbnail={viewer.preferRecovery !== false &&
                  (thumb.presentation !== undefined || (thumb.id === viewer.file.id && viewer.hasRecovery))} />
              </button>
            )
          })}
        </div>
      )}
      <span>
        {viewer.index + 1} / {viewer.count}
        {viewer.hasMore ? '+' : ''}
      </span>
    </div>
  )
}

export function MediaViewerDetails({ viewer }: ViewerProps) {
  if (!viewer.details || viewer.editingNow) return null
  return (
    <aside
      ref={viewer.panel}
      id={viewer.panelId}
      className="media-details bg-surface text-ink"
      aria-label="File details"
    >
      <div className="flex items-center justify-between py-3">
        <h3 className="font-semibold text-base">File details</h3>
        <button
          type="button"
          aria-label="Close details"
          className="rounded-md p-2 hover:bg-inset"
          onClick={viewer.closeDetails}
        >
          <X size={17} />
        </button>
      </div>
      <FileDetails file={{ ...viewer.file, dimensions: viewer.dimensions }} onBoxes={viewer.onBoxes} />
    </aside>
  )
}
