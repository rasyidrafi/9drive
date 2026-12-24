import { useSearchParams } from 'react-router-dom'
import { ViewSwitch } from '@/components/ui/view-switch'
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownWideNarrow, ArrowUpWideNarrow, ChevronLeft, ChevronRight, Grid2X2, Grid3X3, Images, Search, Star, Users, X } from 'lucide-react'
import { FileCover } from '@/components/drive/FileCover'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { GalleryActions } from '@/components/gallery/GalleryActions'
import { API_URL, apiBlob, apiFetch } from '@/lib/api'
import {
  GALLERY_SELECTION_LIMIT,
  galleryDateInfo,
  groupGallery,
  pruneGallerySelection,
  selectGalleryRange,
  selectedGalleryFiles,
  selectedGalleryIndex,
  toggleGallerySelection,
  type GalleryItems,
} from '@/lib/gallery'
import { useGalleryFeed } from '@/lib/use-gallery-feed'
import './gallery.css'

type Tab = 'All' | 'Photos' | 'Videos' | 'Favorites' | 'People'
const TAB_KIND = { All: 'all', Photos: 'photo', Videos: 'video', Favorites: 'all', People: 'all' } as const
const GalleryCover = memo(FileCover)

const tabs: Tab[] = ['All', 'Photos', 'Videos', 'Favorites', 'People']

export function GalleryPage() {
  const [params, setParams] = useSearchParams()
  const tab = tabs.find(view => view.toLowerCase() === params.get('tab')) ?? (params.get('starred') === '1' ? 'Favorites' : 'All')
  const [compact, setCompact] = useState(false)
  const [oldest, setOldest] = useState(false)
  const [query, setQuery] = useState('')
  const [albumId, setAlbumId] = useState<string | undefined>(undefined)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const term = useDeferredValue(query)
  const people = tab === 'People'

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
    kind: people ? 'all' : TAB_KIND[tab],
    order: oldest ? 'asc' : 'desc',
    q: people ? '' : term,
    starred: tab === 'Favorites',
    albumId: people ? undefined : albumId,
  })
  const { files, error, reload } = feed

  // Reloads (e.g. after trashing in GalleryActions) drop vanished items,
  // along with any selection that pointed at them.
  useEffect(() => {
    setSelectedIds((current) => {
      const pruned = pruneGallerySelection(current, files)
      return pruned.size === current.size ? current : pruned
    })
  }, [files])

  const groups = useMemo(() => groupGallery(files), [files])
  const selected = useMemo(() => selectedGalleryFiles(files, selectedIds), [files, selectedIds])
  const atLimit = selectedIds.size >= GALLERY_SELECTION_LIMIT

  const clearSelection = useCallback(() => setSelectedIds(new Set()), [])
  const toggleSelection = useCallback((id: string) => {
    setSelectedIds((current) => toggleGallerySelection(current, id))
  }, [])
  const rangeSelection = useCallback((anchor: string, target: string) => {
    setSelectedIds((current) => selectGalleryRange(files, current, anchor, target))
  }, [files])
  const handleAlbumChange = useCallback((id?: string) => {
    setAlbumId(id)
    setSelectedIds(new Set())
  }, [])

  return (
    <div className="gallery">
      <PageHeader title="Gallery" actions={people ? undefined : (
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
      <div className="gallery-tools">
        <div className="gallery-tabs" role="group" aria-label="Gallery view">
          {tabs.map((view) => (
            <button
              key={view}
              type="button"
              aria-pressed={view === tab}
              aria-current={view === tab ? 'page' : undefined}
              onClick={() => chooseTab(view)}
            >
              {view === 'Favorites' && <Star size={14} aria-hidden="true" className="gallery-tab-star" />}
              {view}
            </button>
          ))}
        </div>
        {!people && (
          <div className="gallery-options">
            {!error && (
              <span role="status">
                {feed.loading && !files.length
                  ? 'Loading…'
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
          </div>
        )}
      </div>

      {people ? (
        <div className="gallery-message">
          <Users size={32} aria-hidden="true" />
          <h2>People</h2>
          <p>Grouping photos by person isn't available yet. 9Drive doesn't scan faces or create face profiles.</p>
        </div>
      ) : (
        <>
          <GalleryActions selected={selected} albumId={albumId} onAlbumChange={handleAlbumChange} onClear={clearSelection} onRefresh={reload} />
          <div className="gallery-selection-bar" aria-live="polite">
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
          </div>
          {!feed.loading && (
            <SelectionShortcuts
              active
              hasSelection={selectedIds.size > 0}
              onToggleCurrent={toggleSelection}
              onRange={rangeSelection}
              onClear={clearSelection}
            />
          )}
          {feed.loading && !files.length ? (
            <div className="gallery-message" role="status">Loading gallery…</div>
          ) : !files.length && error ? (
            <div className="gallery-message" role="alert">
              <p>{error}</p>
              <Button type="button" variant="outline" onClick={reload}>Try again</Button>
            </div>
          ) : !files.length ? (
            <div className="gallery-message">
              <Images size={32} aria-hidden="true" />
              {tab === 'Favorites' ? (
                <>
                  <p>No favorite photos or videos yet. Favorite items from the gallery and they'll collect here.</p>
                  {albumId && <Button type="button" variant="outline" onClick={() => setAlbumId(undefined)}>Show all albums</Button>}
                </>
              ) : albumId ? (
                <>
                  <p>No matching photos or videos in this album.</p>
                  <Button type="button" variant="outline" onClick={() => setAlbumId(undefined)}>Show all albums</Button>
                </>
              ) : term.trim() ? (
                <>
                  <p>No matching photos or videos.</p>
                  <Button type="button" variant="outline" onClick={() => setQuery('')}>Clear filters</Button>
                </>
              ) : (
                <p>Photos and videos you add to My drive will appear here.</p>
              )}
            </div>
          ) : (
            <GalleryTimeline
              groups={groups}
              compact={compact}
              selectedIds={selectedIds}
              atLimit={atLimit}
              feed={feed}
              onToggle={toggleSelection}
              onRange={rangeSelection}
            />
          )}
        </>
      )}
    </div>
  )
}

/**
 * Gallery shortcuts: Space toggles the focused tile, Shift+Space selects the
 * range from the last toggled checkbox, Escape clears the selection. These
 * never hijack typing, open dialogs, or the lightbox — those keep their own
 * Escape handling. The anchor lives here so tile checkboxes stay simple.
 */
function SelectionShortcuts({
  active, hasSelection, onToggleCurrent, onRange, onClear,
}: {
  active: boolean
  hasSelection: boolean
  onToggleCurrent: (id: string) => void
  onRange: (anchor: string, target: string) => void
  onClear: () => void
}) {
  const anchorRef = useRef<string | null>(null)
  const hasSelectionRef = useRef(hasSelection)
  hasSelectionRef.current = hasSelection

  useEffect(() => {
    if (!active) return
    const isEditable = (target: EventTarget | null) =>
      target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable)

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      if (document.querySelector('dialog[open]')) return
      if (isEditable(event.target)) return

      if (event.key === 'Escape') {
        // Only claim Escape when a selection exists; otherwise leave it to
        // whichever handler owns it (menus, search clear, page).
        if (hasSelectionRef.current) {
          anchorRef.current = null
          onClear()
          event.preventDefault()
        }
        return
      }
      if (event.key !== ' ') return

      const target = event.target instanceof HTMLElement ? event.target : null
      const tile = target?.closest<HTMLElement>('[data-gallery-item]')
      const id = tile?.dataset.galleryItem
      if (!id) return
      event.preventDefault()
      if (event.shiftKey && anchorRef.current && anchorRef.current !== id) {
        onRange(anchorRef.current, id)
      } else {
        onToggleCurrent(id)
        anchorRef.current = id
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [active, onToggleCurrent, onRange, onClear])

  return null
}

function GalleryTimeline({
  groups, compact, selectedIds, atLimit, feed, onToggle, onRange,
}: {
  groups: ReturnType<typeof groupGallery>
  compact: boolean
  selectedIds: ReadonlySet<string>
  atLimit: boolean
  feed: ReturnType<typeof useGalleryFeed>
  onToggle: (id: string) => void
  onRange: (anchor: string, target: string) => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const flat = useMemo(() => groups.flatMap((group) => group.items), [groups])
  const selected = selectedGalleryIndex(flat, selectedId)
  const setSelected = useCallback((index: number | null) => {
    setSelectedId(index === null ? null : flat[index]?.file.id ?? null)
  }, [flat])
  const anchorRef = useRef<string | null>(null)

  // Refreshes that remove the previewed file close the lightbox rather than
  // leaving the dialog open on a stale item.
  useEffect(() => {
    if (selectedId !== null && !feed.files.some((file) => file.id === selectedId)) setSelectedId(null)
  }, [feed.files, selectedId])

  const { loadMore, hasMore, loadingMore } = feed
  const sentinelRef = useRef<HTMLDivElement>(null)
  const loadMoreRef = useRef(loadMore)
  loadMoreRef.current = loadMore

  useEffect(() => {
    if (!hasMore) return
    const node = sentinelRef.current
    if (!node || !('IntersectionObserver' in window)) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) loadMoreRef.current()
    }, { rootMargin: '600px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, loadingMore, feed.files.length])

  const toggleFromCheckbox = (id: string, shiftKey: boolean) => {
    if (shiftKey && anchorRef.current && anchorRef.current !== id) {
      onRange(anchorRef.current, id)
    } else {
      onToggle(id)
      anchorRef.current = id
    }
  }

  return (
    <div data-compact={compact}>
      {groups.map((group) => (
        <section key={group.day} className="gallery-day" aria-label={group.label}>
          <h2>
            <time dateTime={group.day === 'unknown-date' ? undefined : group.day}>{group.label}</time>
          </h2>
          <div className="gallery-grid">
            {group.items.map((item) => {
              const { file, video } = item
              const checked = selectedIds.has(file.id)
              return (
                <article
                  key={file.id}
                  className="gallery-item"
                  data-selected={checked || undefined}
                  data-gallery-item={file.id}
                >
                  <button
                    type="button"
                    className="gallery-open"
                    title={`${file.name} — ${item.label}`}
                    aria-label={`Preview ${video ? 'video' : 'photo'}: ${file.name}`}
                    onClick={() => setSelectedId(file.id)}
                  >
                    <span className="gallery-tile">
                      <GalleryCover file={file} />
                      {video && <span className="gallery-badge" aria-hidden="true">Video</span>}
                      {item.starred && <span className="gallery-star" aria-hidden="true"><Star size={14} fill="currentColor" /></span>}
                    </span>
                    <span className="gallery-name" title={file.name}>{file.name}</span>
                  </button>
                  <input
                    type="checkbox"
                    className="gallery-select"
                    checked={checked}
                    disabled={!checked && atLimit}
                    aria-label={`Select ${file.name}`}
                    title={!checked && atLimit ? `Selection is limited to ${GALLERY_SELECTION_LIMIT} items` : undefined}
                    onChange={(event) => toggleFromCheckbox(file.id, 'shiftKey' in event.nativeEvent && event.nativeEvent.shiftKey === true)}
                    onKeyDown={(event) => {
                      // Shift+Space on the checkbox itself extends the range
                      // instead of toggling; plain Space keeps native toggling.
                      if (event.key === ' ' && event.shiftKey) {
                        event.preventDefault()
                        event.stopPropagation()
                        toggleFromCheckbox(file.id, true)
                      }
                    }}
                  />
                </article>
              )
            })}
          </div>
        </section>
      ))}

      {feed.error ? (
        <div className="gallery-message" role="alert">
          <p>Couldn't load more photos or videos. The items above are unchanged.</p>
          <Button type="button" variant="outline" onClick={hasMore ? loadMore : feed.reload}>Try again</Button>
        </div>
      ) : (
        <>
          {hasMore && <div ref={sentinelRef} className="gallery-sentinel" aria-hidden="true" />}
          {loadingMore ? (
            <div className="gallery-message" role="status">Loading more…</div>
          ) : hasMore ? (
            <div className="gallery-message">
              <Button type="button" variant="outline" onClick={() => loadMore()}>Show more</Button>
            </div>
          ) : feed.files.length ? (
            <p className="gallery-end" role="status">End of gallery</p>
          ) : null}
        </>
      )}

      {selected >= 0 && <Lightbox items={flat} index={selected} select={setSelected} onLast={loadMore} />}
    </div>
  )
}

function Lightbox({
  items, index, select, onLast,
}: {
  items: GalleryItems
  index: number
  select: (index: number | null) => void
  onLast: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const item = items[index]
  const step = (delta: number) => select((index + delta + items.length) % items.length)
  const info = galleryDateInfo(item.file)

  useLayoutEffect(() => {
    const element = dialog.current!
    if (!element.open) element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    // Paging onto the last loaded item pulls the next feed page in, so Next
    // keeps working across loaded pages instead of wrapping early.
    if (index === items.length - 1) onLast()
  }, [index, items.length, onLast])

  return (
    <dialog
      ref={dialog}
      className="gallery-lightbox"
      aria-labelledby="gallery-title"
      onCancel={() => select(null)}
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
          {item.starred ? ' · Favorite' : ''}
        </span>
      </div>
      <Button type="button" variant="ghost" size="icon" aria-label="Close preview" onClick={() => select(null)}><X size={18} aria-hidden="true" /></Button>
      <div className="gallery-stage"><Preview key={item.file.id} item={item} /></div>
      {items.length > 1 && (
        <div className="gallery-controls">
          <Button type="button" variant="outline" size="icon" aria-label="Previous item" onClick={() => step(-1)}><ChevronLeft size={18} aria-hidden="true" /></Button>
          <span>{index + 1} / {items.length}</span>
          <Button type="button" variant="outline" size="icon" aria-label="Next item" onClick={() => step(1)}><ChevronRight size={18} aria-hidden="true" /></Button>
        </div>
      )}
    </dialog>
  )
}

function Preview({ item: { file, video } }: { item: GalleryItems[number] }) {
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
      {!ready && <p role="status">Loading preview…</p>}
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
  if (source === null) return <p role="status">Loading thumbnail…</p>
  if (!source) return <p role="alert">Unable to preview this file.</p>
  return <>
    <img src={source} alt={name} onError={() => setSource('')} />
    <p className="absolute bottom-2 rounded-md bg-black/75 px-3 py-2 text-sm text-white" role="status">Thumbnail only · Original preview unavailable</p>
  </>
}
