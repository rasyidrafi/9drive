import { ViewSwitch } from '@/components/ui/view-switch'
import { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownWideNarrow, ArrowUpWideNarrow, ChevronLeft, ChevronRight, Grid2X2, Grid3X3, Images, Search, Users, X } from 'lucide-react'
import { FileCover } from '@/components/drive/FileCover'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { API_URL, apiFetch } from '@/lib/api'
import { filterGallery, indexGallery, selectedGalleryIndex, type GalleryFile, type GalleryFilter, type GalleryItems } from '@/lib/gallery'
import { useDriveListing } from '@/lib/use-drive-listing'
import './gallery.css'

async function loadGallery(path: string, signal: AbortSignal) {
  const { files } = await apiFetch<{ files: GalleryFile[] }>(path, { signal })
  return indexGallery(files)
}

export function GalleryPage() {
  const [tab, setTab] = useState<GalleryFilter | 'People'>('All')
  const [compact, setCompact] = useState(false)
  const [oldest, setOldest] = useState(false)
  const [query, setQuery] = useState('')
  const term = useDeferredValue(query)
  const { data, error, reload } = useDriveListing('/files?kind=media', loadGallery, 'Could not load gallery.')
  useEffect(() => {
    window.addEventListener('9drive:upload-completed', reload)
    return () => window.removeEventListener('9drive:upload-completed', reload)
  }, [reload])
  const items = useMemo(() => data && tab !== 'People' ? filterGallery(data, tab, term, oldest) : [], [data, tab, term, oldest])

  return (
    <div className="gallery">
      <PageHeader title="Gallery" actions={tab !== 'People' && (
        <label className="gallery-search">
          <Search size={16} />
          <input type="search" aria-label="Filter gallery by filename or date added" placeholder="Filter by filename or date" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
      )} />
      <div className="gallery-tools">
        <div className="gallery-tabs" role="group" aria-label="Gallery view">
          {(['All', 'Photos', 'Videos', 'People'] as const).map(view => (
            <button key={view} aria-pressed={view === tab} onClick={() => setTab(view)}>{view}</button>
          ))}
        </div>
        {tab !== 'People' && <div className="gallery-options">
          {data && <span role="status">{items.length.toLocaleString()} {items.length === 1 ? 'item' : 'items'}</span>}
          <button className="gallery-sort" title="Sort by date added" onClick={() => setOldest(!oldest)}>
            {oldest ? <ArrowUpWideNarrow size={15} /> : <ArrowDownWideNarrow size={15} />}
            {oldest ? 'Oldest first' : 'Newest first'}
          </button>
          <ViewSwitch label="Grid density" value={compact ? 'compact' : 'large'} onChange={value => setCompact(value === 'compact')} options={[
            { value: 'large', label: 'Large thumbnails', icon: Grid2X2 },
            { value: 'compact', label: 'Compact thumbnails', icon: Grid3X3 },
          ]} />
        </div>}
      </div>
      {tab === 'People' ? (
        <div className="gallery-message">
          <Users size={32} /><h2>People</h2>
          <p>Grouping photos by person isn’t available yet. 9Drive doesn’t scan faces or create face profiles.</p>
        </div>
      ) : error ? (
        <div className="gallery-message" role="alert">Could not load gallery.<Button variant="outline" onClick={reload}>Try again</Button></div>
      ) : !data ? (
        <div className="gallery-message" role="status">Loading gallery…</div>
      ) : !items.length ? (
        <div className="gallery-message">
          <Images size={32} />
          {data.length ? <><p>No matching photos or videos.</p><Button variant="outline" onClick={() => { setQuery(''); setTab('All') }}>Clear filters</Button></> : <p>Photos and videos you add to My drive will appear here.</p>}
        </div>
      ) : <Timeline items={items} compact={compact} />}
    </div>
  )
}

const pageSize = 96
const GalleryCover = memo(FileCover)

function Timeline({ items, compact }: { items: GalleryItems; compact: boolean }) {
  const [limit, setLimit] = useState(pageSize)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = selectedGalleryIndex(items, selectedId)
  const setSelected = (index: number | null) => setSelectedId(index === null ? null : items[index].file.id)
  const more = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!more.current || !('IntersectionObserver' in window)) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setLimit(count => count + pageSize)
    }, { rootMargin: '600px' })
    observer.observe(more.current)
    return () => observer.disconnect()
  }, [limit, items.length])

  // Only mount covers as the user approaches them. Navigating the lightbox
  // still uses the whole filtered library, independent of the rendered batch.
  const grid = useMemo(() => {
    const days = new Map<string, number[]>()
    for (let i = 0; i < Math.min(limit, items.length); i++) {
      const day = items[i].day
      const indexes = days.get(day) ?? []
      indexes.push(i)
      days.set(day, indexes)
    }
    return Array.from(days, ([day, indexes]) => (
      <section key={day} className="gallery-day">
        <h2><span className="sr-only">Added </span><time dateTime={day}>{items[indexes[0]].label}</time></h2>
        <div className="gallery-grid">
          {indexes.map(index => {
            const { file, video } = items[index]
            return <button key={file.id} className="gallery-open" title={file.name} aria-label={`Preview ${video ? 'video' : 'photo'}: ${file.name}`} onClick={() => setSelectedId(file.id)}>
              <span className="gallery-tile"><GalleryCover file={file} /></span>
              <span className="gallery-name">{file.name}</span>
            </button>
          })}
        </div>
      </section>
    ))
  }, [items, limit])

  return (
    <div data-compact={compact}>
      {grid}
      {limit < items.length && <div ref={more} className="gallery-message"><Button variant="outline" onClick={() => setLimit(limit + pageSize)}>Show more</Button></div>}
      {selected >= 0 && <Lightbox items={items} index={selected} select={setSelected} />}
    </div>
  )
}

function Lightbox({ items, index, select }: { items: GalleryItems; index: number; select: (index: number | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const item = items[index]
  const step = (delta: number) => select((index + delta + items.length) % items.length)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  return (
    <dialog ref={dialog} className="gallery-lightbox" aria-labelledby="gallery-title" onCancel={() => select(null)} onKeyDown={event => {
      event.stopPropagation()
      if (event.target instanceof HTMLVideoElement || event.altKey || event.metaKey || event.ctrlKey) return
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        step(event.key === 'ArrowLeft' ? -1 : 1)
      }
    }}>
      <div className="gallery-caption" aria-live="polite">
        <h2 id="gallery-title" title={item.file.name}>{item.file.name}</h2>
        <span>Added {item.label}</span>
      </div>
      <Button variant="ghost" size="icon" aria-label="Close preview" onClick={() => select(null)}><X size={18} /></Button>
      <div className="gallery-stage"><Preview key={item.file.id} item={item} /></div>
      {items.length > 1 && <div className="gallery-controls">
        <Button variant="outline" size="icon" aria-label="Previous item" onClick={() => step(-1)}><ChevronLeft size={18} /></Button>
        <span>{index + 1} / {items.length}</span>
        <Button variant="outline" size="icon" aria-label="Next item" onClick={() => step(1)}><ChevronRight size={18} /></Button>
      </div>}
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
    apiFetch<{ path: string }>(`/files/${encodeURIComponent(file.id)}/preview-token`, { method: 'POST', signal })
      .then(({ path }) => { if (!signal.aborted) setUrl(`${API_URL}${path}`) })
      .catch(() => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [file.id])

  if (failed) return <p role="alert">Unable to preview this file.</p>
  return <>
    {!ready && <p role="status">Loading preview…</p>}
    {url && (video
      ? <video src={url} controls playsInline preload="metadata" aria-label={file.name} onLoadedMetadata={() => setReady(true)} onError={() => setFailed(true)} />
      : <img src={url} alt={file.name} referrerPolicy="no-referrer" onLoad={() => setReady(true)} onError={() => setFailed(true)} />)}
  </>
}
