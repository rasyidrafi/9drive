import { EmptyState } from '@/components/ui/empty-state'
import { UploadDropZone } from '@/components/drive/UploadDropZone'
import { useSearchParams } from 'react-router-dom'
import { Skeleton } from '@/components/ui/skeleton'
import { ViewSwitch } from '@/components/ui/view-switch'
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, RefObject } from 'react'
import { ArrowDownWideNarrow, ArrowUpWideNarrow, ChevronLeft, ChevronRight, Grid2X2, Grid3X3, Upload, Search, Star, X } from 'lucide-react'
import { FileCover } from '@/components/drive/FileCover'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { GalleryActions } from '@/components/gallery/GalleryActions'
import { API_URL, apiBlob, apiFetch } from '@/lib/api'
import {
  GALLERY_SELECTION_LIMIT,
  galleryDateInfo,
  toggleGallerySelection,
  type GalleryFile,
} from '@/lib/gallery'
import {
  indexTimeline, restoreTimelineAnchor, selectedTimelineFiles, timelineAnchor, timelineArrowTarget, timelineDayGap,
  timelineItemRow, timelineLayout, timelineMetrics, timelineRange, timelineRow, timelineRowCounts,
  timelineScrollTop, timelineVirtualTop, timelineWindow, type TimelineData, type TimelineItem,
} from '@/lib/gallery-virtualization'
import { useGalleryFeed } from '@/lib/use-gallery-feed'
import './gallery.css'

type Tab = 'All' | 'Photos' | 'Videos' | 'Favorites'
const TAB_KIND = { All: 'all', Photos: 'photo', Videos: 'video', Favorites: 'all' } as const
const GalleryCover = memo(FileCover)
const timelineItemCache = new WeakMap<GalleryFile, TimelineItem>()

const tabs: Tab[] = ['All', 'Photos', 'Videos', 'Favorites']

export function GalleryPage() {
  const [params, setParams] = useSearchParams()
  const tab = tabs.find(view => view.toLowerCase() === params.get('tab')) ?? (params.get('starred') === '1' ? 'Favorites' : 'All')
  const [compact, setCompact] = useState(false)
  const [oldest, setOldest] = useState(false)
  const [query, setQuery] = useState('')
  const [albumId, setAlbumId] = useState<string | undefined>(undefined)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const mediaPicker = useRef<HTMLInputElement>(null)
  const activeTabRef = useRef<HTMLButtonElement>(null)
  const term = useDeferredValue(query)

  function chooseTab(next: Tab) {
    if (next === tab) return
    setSelectedIds(new Set())
    const nextParams = new URLSearchParams(params)
    if (next === 'All') nextParams.delete('tab')
    else nextParams.set('tab', next.toLowerCase())
    nextParams.delete('starred')
    setParams(nextParams)
  }

  const feed = useGalleryFeed({
    kind: TAB_KIND[tab],
    order: oldest ? 'asc' : 'desc',
    q: term,
    starred: tab === 'Favorites',
    albumId,
  })
  const { files, error, reload } = feed
  const data = useMemo(() => indexTimeline(files, galleryDateInfo, timelineItemCache), [files])

  // Reloads (e.g. after trashing in GalleryActions) drop vanished items,
  // along with any selection that pointed at them.
  useEffect(() => {
    setSelectedIds((current) => {
      const pruned = new Set([...current].filter((id) => data.indexById.has(id)))
      return pruned.size === current.size ? current : pruned
    })
  }, [data])

  const selected = useMemo(() => selectedTimelineFiles(data, selectedIds), [data, selectedIds])
  const atLimit = selectedIds.size >= GALLERY_SELECTION_LIMIT

  const clearSelection = useCallback(() => setSelectedIds(new Set()), [])
  const toggleSelection = useCallback((id: string) => {
    setSelectedIds((current) => toggleGallerySelection(current, id))
  }, [])
  const rangeSelection = useCallback((anchor: string, target: string) => {
    setSelectedIds((current) => timelineRange(data, current, anchor, target, GALLERY_SELECTION_LIMIT))
  }, [data])
  const handleAlbumChange = useCallback((id?: string) => {
    setAlbumId(id)
    setSelectedIds(new Set())
  }, [])

  useEffect(() => {
    if (!selectedIds.size) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      if (document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches('input:not([type=checkbox]), textarea, select'))) return
      event.preventDefault()
      clearSelection()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [selectedIds.size, clearSelection])

  return (
    <div className="gallery">
      <PageHeader title="Gallery" actions={(
        <label className="gallery-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Filter gallery by filename or date"
            placeholder="Filter by filename or date"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery('') } }}
          />
          {query && (
            <button type="button" className="gallery-search-clear" aria-label="Clear gallery filter" onClick={() => setQuery('')}>
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </label>
      )} />
      <UploadDropZone key={albumId} folderId={null} destination="My drive · Gallery" mediaPicker={mediaPicker}
        blocked={albumId ? 'Choose All albums before uploading. Uploads go to My drive.' : undefined} />
      <div className="gallery-tools">
        <div className="gallery-tabs" role="group" aria-label="Gallery view">
          {tabs.map((view) => (
            <button
              key={view}
              type="button"
              ref={view === tab ? activeTabRef : undefined}
              aria-pressed={view === tab}
              aria-current={view === tab ? 'page' : undefined}
              onClick={() => chooseTab(view)}
            >
              {view === 'Favorites' && <Star size={14} aria-hidden="true" className="gallery-tab-star" />}
              {view}
            </button>
          ))}
        </div>
        {(files.length > 0 || feed.loading) && <div className="gallery-options">
          {!error && (
            <span role="status">
              {feed.loading && !files.length
                ? <Skeleton variant="inline" label="Loading item count…" />
                : `${files.length.toLocaleString()} ${files.length === 1 ? 'item' : 'items'}${feed.hasMore ? '+' : ''}`}
            </span>
          )}
          <button
            type="button"
            className="gallery-sort"
            title="Sort by gallery date"
            aria-pressed={oldest}
            onClick={() => { setOldest((value) => !value); setSelectedIds(new Set()) }}
          >
            {oldest ? <ArrowUpWideNarrow size={15} aria-hidden="true" /> : <ArrowDownWideNarrow size={15} aria-hidden="true" />}
            {oldest ? 'Oldest first' : 'Newest first'}
          </button>
          <ViewSwitch
            label="Grid density"
            value={compact ? 'compact' : 'large'}
            onChange={(value) => setCompact(value === 'compact')}
            options={[
              { value: 'large', label: 'Large thumbnails', icon: Grid2X2 },
              { value: 'compact', label: 'Compact thumbnails', icon: Grid3X3 },
            ]}
          />
        </div>}
      </div>

      <GalleryActions selected={selected} albumId={albumId} onAlbumChange={handleAlbumChange} onClear={clearSelection} onRefresh={reload} onMutation={feed.reconcile} />
      {files.length > 0 && <div className="gallery-selection-bar" aria-live="polite">
        {selectedIds.size > 0 ? (
          <>
            <span>
              {selectedIds.size} selected{atLimit ? ` (limit ${GALLERY_SELECTION_LIMIT})` : ''}
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={clearSelection}>Clear selection</Button>
          </>
        ) : (
          <span className="gallery-selection-hint">Select up to {GALLERY_SELECTION_LIMIT} items with the checkboxes.</span>
        )}
      </div>}
      {feed.loading && !files.length ? (
        <Skeleton variant="gallery" compact={compact} label="Loading gallery…" />
      ) : !files.length && error ? (
        <div className="gallery-message" role="alert">
          <p>{error}</p>
          <Button type="button" variant="outline" onClick={reload}>Try again</Button>
        </div>
      ) : !files.length && term.trim() ? (
        <EmptyState illustration="search" title={`No matches for “${term.trim()}”`}
          description="Try a different filename or date."
          action={<Button type="button" onClick={() => setQuery('')}>Clear filters</Button>} />
      ) : !files.length && albumId ? (
        <EmptyState illustration="gallery" title="No matching items in this album"
          description="Choose another album or browse your whole gallery."
          action={<Button type="button" onClick={() => handleAlbumChange()}>Show all albums</Button>} />
      ) : !files.length && tab === 'Favorites' ? (
        <EmptyState illustration="starred" title="No favorites yet"
          description="Star a photo or video to keep it here."
          action={<Button type="button" onClick={() => chooseTab('All')}>Browse gallery</Button>} />
      ) : !files.length ? (
        <EmptyState illustration="gallery" title={tab === 'All' ? 'No photos or videos yet' : `No ${tab.toLowerCase()} yet`}
          description="Photos and videos you upload to My drive will appear here."
          action={<Button type="button" onClick={() => mediaPicker.current?.click()}><Upload aria-hidden="true" />Upload media</Button>} />
      ) : (
        <GalleryTimeline
          data={data}
          compact={compact}
          selectedIds={selectedIds}
          atLimit={atLimit}
          feed={feed}
          onToggle={toggleSelection}
          onRange={rangeSelection}
          fallbackFocus={activeTabRef}
        />
      )}
    </div>
  )
}

type TileFocus = { id: string; control: 'open' | 'select' }

function readTileFocus(target: EventTarget | null): TileFocus | null {
  if (!(target instanceof HTMLElement)) return null
  const control = target.dataset.galleryControl
  const id = target.closest<HTMLElement>('[data-gallery-item]')?.dataset.galleryItem
  return id !== undefined && (control === 'open' || control === 'select') ? { id, control } : null
}

function useTimelineViewport(canvasRef: RefObject<HTMLElement | null>) {
  const [viewport, setViewport] = useState({ top: 0, height: 0, width: 0, windowWidth: 0 })
  const measure = useCallback(() => {
    const bounds = canvasRef.current?.getBoundingClientRect()
    if (!bounds) return
    const next = { top: -bounds.top, height: window.innerHeight, width: bounds.width, windowWidth: window.innerWidth }
    setViewport((previous) => previous.top === next.top && previous.height === next.height && previous.width === next.width &&
      previous.windowWidth === next.windowWidth ? previous : next)
  }, [canvasRef])

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let frame: number | null = null
    function schedule() {
      if (frame !== null) return
      frame = window.requestAnimationFrame(() => { frame = null; measure() })
    }
    measure()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    observer?.observe(canvas)
    // Tool wrapping and the selection summary can move the timeline's origin.
    const page = canvas.closest('.gallery')
    if (page) observer?.observe(page)
    return () => {
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      observer?.disconnect()
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [canvasRef, measure])
  return { viewport, measure }
}

function GalleryTimeline({
  data, compact, selectedIds, atLimit, feed, onToggle, onRange, fallbackFocus,
}: {
  data: TimelineData
  compact: boolean
  selectedIds: ReadonlySet<string>
  atLimit: boolean
  feed: ReturnType<typeof useGalleryFeed>
  onToggle: (id: string) => void
  onRange: (anchor: string, target: string) => void
  fallbackFocus: RefObject<HTMLButtonElement | null>
}) {
  const canvasRef = useRef<HTMLElement>(null)
  const { viewport, measure } = useTimelineViewport(canvasRef)
  const metrics = useMemo(() => timelineMetrics(viewport.width, viewport.windowWidth, compact), [viewport.width, viewport.windowWidth, compact])
  const rowCounts = useMemo(() => timelineRowCounts(data.days, metrics.columns), [data.days, metrics.columns])
  const layout = useMemo(() => timelineLayout(data, metrics, rowCounts), [data, metrics, rowCounts])
  const virtualTop = timelineVirtualTop(layout, viewport.top, viewport.height)
  const shift = virtualTop - viewport.top

  const [previewId, setPreviewId] = useState<string | null>(null)
  const previewIndex = previewId === null ? undefined : data.indexById.get(previewId)
  const openerRef = useRef<string | null>(null)
  const [focused, setFocused] = useState<TileFocus | null>(null)
  const focusedElementRef = useRef<HTMLElement | null>(null)
  const pendingFocus = useRef<TileFocus | null>(null)
  const pinnedId = openerRef.current ?? focused?.id
  const pinnedIndex = pinnedId === undefined ? undefined : data.indexById.get(pinnedId)
  const slices = timelineWindow(layout, virtualTop, viewport.height, pinnedIndex)
  const anchorRef = useRef<string | null>(null)
  const previousView = useRef({ layout, viewport })

  // Keep the same first visible file through density changes, resize and
  // refresh. Native scroll anchoring can't track recycled virtual rows.
  useLayoutEffect(() => {
    const previous = previousView.current
    previousView.current = { layout, viewport }
    if ((previous.layout === layout && previous.viewport.height === viewport.height) || !previous.viewport.width) return
    const anchor = timelineAnchor(previous.layout, timelineVirtualTop(previous.layout, previous.viewport.top, previous.viewport.height))
    if (!anchor || !canvasRef.current) return
    const top = timelineScrollTop(layout, restoreTimelineAnchor(layout, anchor), viewport.height)
    const delta = top + canvasRef.current.getBoundingClientRect().top
    if (Math.abs(delta) >= 1) {
      window.scrollBy({ top: delta, behavior: 'instant' })
      measure()
    }
  }, [layout, viewport, measure])

  const focusTile = useCallback((target: TileFocus) => {
    pendingFocus.current = target
    setFocused(target)
  }, [])

  const openPreview = useCallback((id: string) => {
    openerRef.current = id
    setPreviewId(id)
  }, [])
  const closePreview = useCallback(() => {
    const opener = openerRef.current
    openerRef.current = null
    setPreviewId(null)
    if (opener !== null) focusTile({ id: opener, control: 'open' })
  }, [focusTile])

  useLayoutEffect(() => {
    // Follow the preview by ID; if it vanishes on refresh, close the dialog
    // and return to its opener (or the timeline if that vanished too).
    if (previewId !== null && previewIndex === undefined) closePreview()
  }, [previewId, previewIndex, closePreview])

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const target = pendingFocus.current
    const active = document.activeElement
    // Reflow may change a row's key and replace its focused tile. Restoration
    // shouldn't swipe focus from a toolbar button or an open dialog.
    const oldControl = focusedElementRef.current
    const lostFocus = oldControl && ((!oldControl.isConnected && active === document.body) ||
      (oldControl.matches(':disabled') && (active === oldControl || active === document.body)))
    const restoring = target ?? (lostFocus && previewId === null ? focused : null)
    if (!canvas || !restoring) return
    const index = data.indexById.get(restoring.id)
    const tile = index === undefined ? null : canvas.querySelector(`[data-gallery-index="${index}"]`)
    const control = tile?.querySelector<HTMLElement>(`[data-gallery-control="${restoring.control}"]:not(:disabled)`) ??
      tile?.querySelector<HTMLElement>('.gallery-open') ?? canvas
    pendingFocus.current = null
    control.focus({ preventScroll: true })
    if (index === undefined) setFocused(null)
    if (target && index !== undefined) {
      const row = timelineItemRow(layout, index)
      const rawTop = -canvas.getBoundingClientRect().top
      const top = timelineVirtualTop(layout, rawTop, viewport.height)
      const masthead = document.querySelector('.folio-masthead')?.getBoundingClientRect().height ?? 0
      const margin = masthead + layout.metrics.headingHeight + 8
      const desiredTop = row.top < top + margin ? row.top - margin
        : Math.max(top, row.top + layout.rowHeight - viewport.height + 6)
      if (desiredTop !== top) {
        window.scrollBy({ top: timelineScrollTop(layout, desiredTop, viewport.height) - rawTop, behavior: 'instant' })
        measure()
      }
    }
  })

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    return () => {
      if (!openerRef.current && !canvas?.contains(document.activeElement)) return
      // An empty refresh can remove the entire timeline and its lightbox.
      queueMicrotask(() => {
        if (!canvas?.isConnected && document.activeElement === document.body) fallbackFocus.current?.focus({ preventScroll: true })
      })
    }
  }, [fallbackFocus])

  const { loadMore, hasMore, loadingMore } = feed
  const sentinelRef = useRef<HTMLDivElement>(null)
  const [moreFocused, setMoreFocused] = useState(false)
  const busy = feed.loading || loadingMore

  useEffect(() => {
    if (!hasMore || busy || feed.error) return
    const node = sentinelRef.current
    if (!node || !('IntersectionObserver' in window)) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) loadMore()
    }, { rootMargin: '600px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, busy, feed.error, feed.files.length, loadMore])

  useLayoutEffect(() => {
    if (!selectedIds.size) anchorRef.current = null
  }, [selectedIds.size])

  const toggle = useCallback((id: string, shiftKey: boolean) => {
    if (shiftKey && anchorRef.current && anchorRef.current !== id && data.indexById.has(anchorRef.current)) {
      onRange(anchorRef.current, id)
    } else {
      onToggle(id)
      anchorRef.current = id
    }
  }, [data.indexById, onRange, onToggle])

  function onTimelineKeyDown(event: KeyboardEvent<HTMLElement>) {
    const target = readTileFocus(event.target)
    if (!target || event.defaultPrevented || event.altKey) return
    const index = data.indexById.get(target.id)
    if (index === undefined) return
    if (event.key === ' ' && !event.ctrlKey && !event.metaKey && (target.control === 'open' || event.shiftKey)) {
      event.preventDefault()
      toggle(target.id, event.shiftKey)
      return
    }
    const canSelect = (id: string) => !atLimit || selectedIds.has(id)
    if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey) {
      // The adjacent item may not exist in the DOM (including across days).
      // Let the browser handle same-tile tabbing and the actual boundaries.
      if ((!event.shiftKey && target.control === 'open' && canSelect(target.id)) ||
          (event.shiftKey && target.control === 'select')) return
      const next = data.items[index + (event.shiftKey ? -1 : 1)]
      if (!next) return
      event.preventDefault()
      focusTile({ id: next.file.id, control: event.shiftKey && canSelect(next.file.id) ? 'select' : 'open' })
      return
    }
    const wholeTimeline = event.ctrlKey || event.metaKey
    if (wholeTimeline && event.key !== 'Home' && event.key !== 'End') return
    const next = timelineArrowTarget(layout, index, event.key, wholeTimeline)
    if (next === undefined) return
    event.preventDefault()
    if (next !== index) {
      const id = data.items[next].file.id
      focusTile({ id, control: target.control === 'select' && canSelect(id) ? 'select' : 'open' })
    }
  }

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
        style={{
          height: layout.scrollHeight,
          '--gallery-columns': metrics.columns,
          '--gallery-column-gap': `${metrics.columnGap}px`,
          '--gallery-tile-height': `${metrics.tileHeight}px`,
          '--gallery-name-height': `${metrics.nameHeight}px`,
          '--gallery-name-gap': `${metrics.nameGap}px`,
          '--gallery-heading-height': `${metrics.headingHeight}px`,
        } as CSSProperties}
        onKeyDown={onTimelineKeyDown}
        onFocusCapture={(event) => {
          const target = readTileFocus(event.target)
          if (target && event.target instanceof HTMLElement) {
            focusedElementRef.current = event.target
            setFocused((current) => current?.id === target.id && current.control === target.control ? current : target)
          }
        }}
        onBlurCapture={(event) => {
          if (event.relatedTarget instanceof Node) {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              focusedElementRef.current = null
              setFocused(null)
            }
          } else {
            // A click on paper can blur without a related target. Don't keep
            // that tile pinned, but do retain it if React is replacing it.
            const blurred = event.target
            queueMicrotask(() => {
              if (focusedElementRef.current === blurred && blurred.isConnected && !blurred.matches(':disabled') && document.activeElement !== blurred) {
                focusedElementRef.current = null
                setFocused(null)
              }
            })
          }
        }}
      >
        {slices.map(({ dayIndex, rows }) => {
          const day = data.days[dayIndex]
          const top = layout.dayTop(dayIndex) + timelineDayGap
          return (
            <section key={data.items[day.start].file.id} className="gallery-day" aria-label={day.label}
              style={{ top: top - shift, height: layout.dayTop(dayIndex + 1) - top }}>
              <h2><time dateTime={day.day === 'unknown-date' ? undefined : day.day}>{day.label}</time></h2>
              {rows.map((rowIndex) => {
                const row = timelineRow(layout, dayIndex, rowIndex)
                return (
                  <div key={data.items[row.start].file.id} className="gallery-grid" style={{ top: row.top - top }}>
                    {data.items.slice(row.start, row.end).map((item, column) => (
                      <GalleryTile key={item.file.id} item={item} index={row.start + column} checked={selectedIds.has(item.file.id)}
                        atLimit={atLimit} onPreview={openPreview} onToggle={toggle} />
                    ))}
                  </div>
                )
              })}
            </section>
          )
        })}
      </section>

      {hasMore && <div ref={sentinelRef} className="gallery-sentinel" aria-hidden="true" />}
      {hasMore || feed.error || moreFocused ? (
        <div className="gallery-message">
          {feed.error && <p role="alert">Couldn't load more photos or videos. The items above are unchanged.</p>}
          <Button type="button" variant={hasMore || feed.error ? 'outline' : 'ghost'}
            aria-disabled={busy || (!hasMore && !feed.error) || undefined}
            tabIndex={hasMore || feed.error ? undefined : -1}
            onFocus={() => setMoreFocused(true)} onBlur={() => setMoreFocused(false)}
            onClick={() => { if (!busy) { if (hasMore) loadMore(); else if (feed.error) feed.reload() } }}>
            {loadingMore ? <Skeleton variant="inline" label="Loading more…" /> : feed.error ? 'Try again' : hasMore ? 'Show more' : 'End of gallery'}
          </Button>
        </div>
      ) : <p className="gallery-end" role="status">End of gallery</p>}

      {previewIndex !== undefined && <Lightbox items={data.items} index={previewIndex}
        select={(index) => setPreviewId(data.items[index].file.id)} close={closePreview} onLast={loadMore}
        hasMore={hasMore} autoLoad={hasMore && !busy && !feed.error} />}
    </>
  )
}

const GalleryTile = memo(function GalleryTile({ item, index, checked, atLimit, onPreview, onToggle }: {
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

function Lightbox({
  items, index, select, close, onLast, hasMore, autoLoad,
}: {
  items: readonly TimelineItem[]
  index: number
  select: (index: number) => void
  close: () => void
  onLast: () => void
  hasMore: boolean
  autoLoad: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const item = items[index]
  const last = index === items.length - 1
  const step = (delta: number) => {
    if (delta > 0 && last && hasMore) onLast()
    else select((index + delta + items.length) % items.length)
  }
  const info = galleryDateInfo(item.file)

  useLayoutEffect(() => {
    const element = dialog.current!
    if (!element.open) element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    if (last && autoLoad) onLast()
  }, [last, autoLoad, onLast])

  return (
    <dialog
      ref={dialog}
      className="gallery-lightbox"
      aria-labelledby="gallery-title"
      onCancel={(event) => { event.preventDefault(); close() }}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.target instanceof HTMLVideoElement || event.altKey || event.metaKey || event.ctrlKey) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          step(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
    >
      <div className="gallery-caption" aria-live="polite">
        <h2 id="gallery-title" title={item.file.name}>{item.file.name}</h2>
        <span>
          {info.source === 'captured' ? 'Taken' : 'Added'} {info.label}
          {item.file.starred ? ' · Favorite' : ''}
        </span>
      </div>
      <Button type="button" variant="ghost" size="icon" aria-label="Close preview" onClick={close}><X size={18} aria-hidden="true" /></Button>
      <div className="gallery-stage"><Preview key={item.file.id} item={item} /></div>
      {(items.length > 1 || hasMore) && (
        <div className="gallery-controls">
          <Button type="button" variant="outline" size="icon" aria-label="Previous item" onClick={() => step(-1)}><ChevronLeft size={18} aria-hidden="true" /></Button>
          <span>{index + 1} / {items.length}</span>
          <Button type="button" variant="outline" size="icon" aria-label="Next item" onClick={() => step(1)}><ChevronRight size={18} aria-hidden="true" /></Button>
        </div>
      )}
    </dialog>
  )
}

function Preview({ item: { file, video } }: { item: TimelineItem }) {
  const [url, setUrl] = useState('')
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setUrl('')
    setReady(false)
    setFailed(false)
    apiFetch<{ path: string }>(`/files/${encodeURIComponent(file.id)}/preview-token`, { method: 'POST', signal })
      .then(({ path }) => { if (!signal.aborted) setUrl(`${API_URL}${path}`) })
      .catch(() => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [file.id])

  if (failed) return <ReducedPreview id={file.id} name={file.name} />
  return (
    <>
      {!ready && <Skeleton variant="preview" label="Loading preview…" />}
      {url && (video
        ? <video src={url} controls playsInline preload="metadata" aria-label={file.name} onLoadedMetadata={() => setReady(true)} onError={() => setFailed(true)} />
        : <img src={url} alt={file.name} referrerPolicy="no-referrer" onLoad={() => setReady(true)} onError={() => setFailed(true)} />)}
    </>
  )
}

// Some browsers cannot open an original HEIC or video codec. Show the
// authenticated derivative and make its reduced quality explicit.
function ReducedPreview({ id, name }: { id: string; name: string }) {
  const [source, setSource] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    apiBlob(`/files/${encodeURIComponent(id)}/thumbnail`, { signal: controller.signal })
      .then(blob => {
        if (controller.signal.aborted) return
        url = URL.createObjectURL(blob)
        setSource(url)
      })
      .catch(() => { if (!controller.signal.aborted) setSource('') })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [id])
  if (source === null) return <Skeleton variant="preview" label="Loading thumbnail…" />
  if (!source) return <p role="alert">Unable to preview this file.</p>
  return <>
    <img src={source} alt={name} onError={() => setSource('')} />
    <p className="absolute bottom-2 rounded-md bg-black/75 px-3 py-2 text-sm text-white" role="status">Thumbnail only · Original preview unavailable</p>
  </>
}
