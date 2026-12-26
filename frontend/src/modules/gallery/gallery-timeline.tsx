import { memo, useMemo, useRef, type RefObject } from 'react'
import { shifted } from '@/lib/collection-selection'
import { Star } from 'lucide-react'
import { formatBytes } from '@/lib/api'
import { FileCover } from '@/components/drive/FileCover'
import { GALLERY_SELECTION_LIMIT } from '@/lib/gallery'
import { galleryGeometry } from '@/components/gallery/gallery-geometry'
import {
  timelineDayGap,
  timelineRow,
  type TimelineItem,
  timelineLayout,
  timelineMetrics,
  timelineRowCounts,
  timelineVirtualTop,
  timelineWindow,
  type TimelineData,
} from '@/lib/gallery-virtualization'
import type { UseGalleryFeedResult } from '@/lib/use-gallery-feed'
import { GalleryPagination } from './gallery-pagination'
import { useGalleryTimelineFocus } from './gallery-timeline-focus'
import { GalleryTimelinePreview } from './gallery-timeline-preview'
import { useGalleryTimelineSelection } from './gallery-timeline-selection'
import { useTimelineScrollAnchor, useTimelineViewport } from './gallery-timeline-viewport'

type GalleryTimelineProps = {
  data: TimelineData
  compact: boolean
  list?: boolean
  selectedIds: ReadonlySet<string>
  atLimit: boolean
  feed: UseGalleryFeedResult
  onToggle: (id: string) => void
  onRange: (anchor: string, target: string) => void
  fallbackFocus: RefObject<HTMLButtonElement | null>
}

export function GalleryTimeline({
  data,
  compact,
  list = false,
  selectedIds,
  atLimit,
  feed,
  onToggle,
  onRange,
  fallbackFocus,
}: GalleryTimelineProps) {
  const canvasRef = useRef<HTMLElement>(null)
  const { viewport, measure } = useTimelineViewport(canvasRef)
  const metrics = useMemo(
    () => timelineMetrics({ width: viewport.width, viewportWidth: viewport.windowWidth, compact, list }),
    [viewport.width, viewport.windowWidth, compact, list],
  )
  const rowCounts = useMemo(
    () => timelineRowCounts(data.days, metrics.columns),
    [data.days, metrics.columns],
  )
  const layout = useMemo(
    () => timelineLayout(data, { metrics, rowCounts }),
    [data, metrics, rowCounts],
  )
  const virtualTop = timelineVirtualTop(layout, {
    scrollTop: viewport.top,
    viewportHeight: viewport.height,
  })
  const shift = virtualTop - viewport.top

  useTimelineScrollAnchor(canvasRef, { layout, viewport, measure })
  const focus = useGalleryTimelineFocus(canvasRef, {
    data,
    layout,
    height: viewport.height,
    measure,
    fallbackFocus,
  })
  const { toggle, onTimelineKeyDown } = useGalleryTimelineSelection(
    { data, selectedIds, atLimit, onToggle, onRange },
    { layout, focusTile: focus.focusTile },
  )
  /* WHY: Until measurement the estimated tile is 1px high, so mounting rows
   * would request thumbnails outside the viewport. */
  const slices =
    viewport.width > 0
      ? timelineWindow(layout, {
          top: virtualTop,
          viewportHeight: viewport.height,
          pinnedIndex: focus.pinnedIndex,
        })
      : []

  return (
    <>
      <p className="sr-only" id="gallery-timeline-help">
        Use the arrow keys to move between items, Enter to preview, Space to select, and Shift+Space
        to select a range. Ctrl or Command-click toggles an item. Shift-click selects a range.
        Ctrl or Command+A selects loaded items up to the limit of {GALLERY_SELECTION_LIMIT}.
        Control+Home and Control+End jump to the first and last loaded items.
      </p>
      <section
        ref={canvasRef}
        className="gallery-timeline"
        tabIndex={-1}
        aria-label="Gallery timeline"
        aria-describedby="gallery-timeline-help"
        data-compact={compact}
        style={{ height: layout.scrollHeight, ...galleryGeometry(metrics) }}
        onKeyDown={onTimelineKeyDown}
        onFocusCapture={focus.onFocusCapture}
        onBlurCapture={focus.onBlurCapture}
      >
        <GalleryTimelineRows
          data={data}
          layout={layout}
          slices={slices}
          shift={shift}
          selectedIds={selectedIds}
          atLimit={atLimit}
          openPreview={focus.openPreview}
          toggle={toggle}
        />
      </section>
      <GalleryPagination feed={feed} />
      <GalleryTimelinePreview
        data={data}
        feed={feed}
        preview={focus.preview}
        previewIndex={focus.previewIndex}
        setPreviewId={focus.setPreviewId}
        closePreview={focus.closePreview}
      />
    </>
  )
}

type GalleryTimelineRowsProps = {
  data: TimelineData
  layout: ReturnType<typeof timelineLayout>
  slices: ReturnType<typeof timelineWindow>
  shift: number
  selectedIds: ReadonlySet<string>
  atLimit: boolean
  openPreview: (id: string) => void
  toggle: (id: string, shift: boolean) => void
}

function GalleryTimelineRows({
  data,
  layout,
  slices,
  shift,
  selectedIds,
  atLimit,
  openPreview,
  toggle,
}: GalleryTimelineRowsProps) {
  return (
    <>
      {slices.map(({ dayIndex, rows }) => {
        const day = data.days.at(dayIndex)
        if (!day) return null
        const top = layout.dayTop(dayIndex) + timelineDayGap
        return (
          <section
            key={data.items[day.start].file.id}
            className="gallery-day"
            aria-label={day.label}
            style={{ top: top - shift, height: layout.dayTop(dayIndex + 1) - top }}
          >
            <h2>
              <time dateTime={day.day === 'unknown-date' ? undefined : day.day}>{day.label}</time>
            </h2>
            {rows.map((rowIndex) => {
              const row = timelineRow(layout, { dayIndex, rowIndex })
              return (
                <div
                  key={data.items[row.start].file.id}
                  className="gallery-grid"
                  style={{ top: row.top - top }}
                >
                  {data.items.slice(row.start, row.end).map((item, column) => (
                    <GalleryTile
                      key={item.file.id}
                      item={item}
                      index={row.start + column}
                      checked={selectedIds.has(item.file.id)}
                      atLimit={atLimit}
                      onPreview={openPreview}
                      onToggle={toggle}
                    />
                  ))}
                </div>
              )
            })}
          </section>
        )
      })}
    </>
  )
}

const GalleryCover = memo(FileCover)

const GalleryTile = memo(function GalleryTile({
  item,
  index,
  checked,
  atLimit,
  onPreview,
  onToggle,
}: {
  item: TimelineItem
  index: number
  checked: boolean
  atLimit: boolean
  onPreview: (id: string) => void
  onToggle: (id: string, shiftKey: boolean) => void
}) {
  const { file, video } = item
  return (
    <article
      className="gallery-item"
      data-selected={checked || undefined}
      data-gallery-item={file.id}
      data-gallery-index={index}
    >
      <button
        type="button"
        className="gallery-open"
        data-gallery-control="open"
        title={`${file.name} — ${item.label}`}
        aria-label={`Preview ${video ? 'video' : 'photo'}: ${file.name}`}
        onClick={event => {
          if (event.ctrlKey || event.metaKey || event.shiftKey) onToggle(file.id, event.shiftKey)
          else onPreview(file.id)
        }}
      >
        <span className="gallery-tile">
          <GalleryCover file={file} />
          {video && (
            <span className="gallery-badge" aria-hidden="true">
              Video
            </span>
          )}
          {file.starred && (
            <span className="gallery-star" aria-hidden="true">
              <Star size={14} fill="currentColor" />
            </span>
          )}
        </span>
        <span className="gallery-name" title={file.name}>
          {file.name}
        </span>
        <span className="gallery-meta"><span>{item.label} · {file.mimeType.split('/')[1]?.toUpperCase()}</span>
          <strong>{file.sizeBytes !== undefined ? formatBytes(file.sizeBytes) : '—'}</strong></span>
      </button>
      <input
        type="checkbox"
        className="gallery-select"
        data-gallery-control="select"
        checked={checked}
        disabled={!checked && atLimit}
        aria-label={`Select ${file.name}`}
        title={
          !checked && atLimit
            ? `Selection is limited to ${GALLERY_SELECTION_LIMIT} items`
            : undefined
        }
        onChange={event => onToggle(file.id, shifted(event))}
      />
    </article>
  )
})
