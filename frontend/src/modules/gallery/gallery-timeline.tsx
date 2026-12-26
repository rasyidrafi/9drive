import { useMemo, useRef } from 'react'
import type { RefObject } from 'react'
import { galleryGeometry } from '@/components/gallery/gallery-geometry'
import { timelineLayout, timelineMetrics, timelineRowCounts, timelineVirtualTop, timelineWindow, type TimelineData } from '@/lib/gallery-virtualization'
import type { UseGalleryFeedResult } from '@/lib/use-gallery-feed'
import { GalleryPagination } from './gallery-pagination'
import { useGalleryTimelineFocus } from './gallery-timeline-focus'
import { GalleryTimelinePreview } from './gallery-timeline-preview'
import { GalleryTimelineRows } from './gallery-timeline-rows'
import { useGalleryTimelineSelection } from './gallery-timeline-selection'
import { useTimelineScrollAnchor, useTimelineViewport } from './gallery-timeline-viewport'

type GalleryTimelineProps = {
  data: TimelineData
  compact: boolean
  selectedIds: ReadonlySet<string>
  atLimit: boolean
  feed: UseGalleryFeedResult
  onToggle: (id: string) => void
  onRange: (anchor: string, target: string) => void
  fallbackFocus: RefObject<HTMLButtonElement | null>
}

export function GalleryTimeline({ data, compact, selectedIds, atLimit, feed, onToggle, onRange, fallbackFocus }: GalleryTimelineProps) {
  const canvasRef = useRef<HTMLElement>(null)
  const { viewport, measure } = useTimelineViewport(canvasRef)
  const metrics = useMemo(() => timelineMetrics({ width: viewport.width, viewportWidth: viewport.windowWidth, compact }), [viewport.width, viewport.windowWidth, compact])
  const rowCounts = useMemo(() => timelineRowCounts(data.days, metrics.columns), [data.days, metrics.columns])
  const layout = useMemo(() => timelineLayout(data, { metrics, rowCounts }), [data, metrics, rowCounts])
  const virtualTop = timelineVirtualTop(layout, { scrollTop: viewport.top, viewportHeight: viewport.height })
  const shift = virtualTop - viewport.top

  useTimelineScrollAnchor(canvasRef, { layout, viewport, measure })
  const focus = useGalleryTimelineFocus(canvasRef, { data, layout, height: viewport.height, measure, fallbackFocus })
  const { toggle, onTimelineKeyDown } = useGalleryTimelineSelection({ data, selectedIds, atLimit, onToggle, onRange }, { layout, focusTile: focus.focusTile })
  /* WHY: Until measurement the estimated tile is 1px high, so mounting rows
   * would request thumbnails outside the viewport. */
  const slices = viewport.width > 0 ? timelineWindow(layout, { top: virtualTop, viewportHeight: viewport.height, pinnedIndex: focus.pinnedIndex }) : []

  return (
    <>
      <p className="sr-only" id="gallery-timeline-help">
        Use the arrow keys to move between items, Enter to preview, Space to select, and Shift+Space to select a range.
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
        <GalleryTimelineRows data={data} layout={layout} slices={slices} shift={shift} selectedIds={selectedIds}
          atLimit={atLimit} openPreview={focus.openPreview} toggle={toggle} />
      </section>
      <GalleryPagination feed={feed} />
      <GalleryTimelinePreview data={data} feed={feed} preview={focus.preview} previewIndex={focus.previewIndex}
        setPreviewId={focus.setPreviewId} closePreview={focus.closePreview} />
    </>
  )
}
