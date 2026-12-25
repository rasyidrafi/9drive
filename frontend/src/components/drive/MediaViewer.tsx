import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, Info, Maximize, Minimize, Star, X, ZoomIn, ZoomOut } from 'lucide-react'
import { API_URL, apiBlob, apiFetch } from '@/lib/api'
import { acquireThumbnail, type ThumbnailLease } from '@/lib/thumbnail-cache'
import { thumbnailPath } from '@/lib/thumbnail-policy'
import { constrainPan, filmstripIndices } from '@/lib/media-viewer'
import { saveDownload } from '@/lib/save-download'
import { useToast } from '@/components/ui/toast'
import { FileCover } from './FileCover'
import { FileDetails } from './FileDetailsDrawer'
import type { DetailBox } from '@/lib/detail-box'
import './media-viewer.css'

type Media = { id: string; thumbnailVersion: string; name: string; mimeType?: string }
type Direction = -1 | 1

/** Prefetch only just beyond the active item in the viewer's travel direction. */
export function directionalPrefetchIndices(index: number, count: number, direction: Direction, distance = 2): number[] {
  if (direction !== 1 && direction !== -1) return []
  if (!Number.isInteger(index) || !Number.isInteger(count) || count <= 0 || index < 0 || index >= count) return []
  const positions: number[] = []
  const steps = Math.max(1, Math.floor(distance))
  for (let offset = 1; offset <= steps; offset++) {
    const position = index + direction * offset
    if (position >= 0 && position < count) positions.push(position)
  }
  return positions
}
type Props = {
  index: number
  count: number
  fileAt: (index: number) => Media
  caption: string
  starred?: boolean
  onStar: () => Promise<boolean>
  select: (index: number) => void
  close: () => void
  hasMore?: boolean
  loadMore?: () => void
  autoLoad?: boolean
}

export function MediaViewer({ index, count, fileAt, caption, starred, onStar, select, close, hasMore, loadMore, autoLoad }: Props) {
  const title = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const requestedFullscreen = useRef(false)
  const [saving, setSaving] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const { toast, notify } = useToast()
  const file = fileAt(index)
  const previousIndex = useRef(index)
  const directionRef = useRef<Direction>(index > 0 && index === count - 1 ? -1 : 1)
  const direction = index > previousIndex.current ? 1 : index < previousIndex.current ? -1 : directionRef.current
  const mediaKey = `${file.id}:${file.thumbnailVersion}`
  const [details, setDetails] = useState(false)
  const [overlay, setOverlay] = useState<{ id: string; boxes: DetailBox[] }>()
  const onBoxes = useCallback((boxes: DetailBox[]) => setOverlay({ id: mediaKey, boxes }), [mediaKey])
  const info = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const panelId = useId()
  function closeDetails() {
    setDetails(false)
    info.current?.focus()
  }
  useLayoutEffect(() => {
    if (details && panel.current) panel.current.scrollTop = 0
  }, [details, mediaKey])
  const last = index === count - 1
  const multiple = count > 1 || hasMore
  const [scale, setScale] = useState({ id: mediaKey, value: 1 })
  const zoom = scale.id === mediaKey ? scale.value : 1
  const video = file.mimeType?.startsWith('video/')
  function resize(value: number) {
    setScale({ id: mediaKey, value: Math.max(1, Math.min(4, value)) })
  }
  function choose(next: number) {
    if (next >= count && hasMore) { loadMore?.(); return }
    if (next < 0 || next >= count || next === index) return
    resize(1)
    select(next)
  }
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    setFullscreen(document.fullscreenElement !== null)
    const changed = () => setFullscreen(document.fullscreenElement !== null)
    document.addEventListener('fullscreenchange', changed)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      if (requestedFullscreen.current && document.fullscreenElement === document.documentElement) void document.exitFullscreen()
      element.close()
    }
  }, [])
  useLayoutEffect(() => {
    const rail = strip.current
    if (!rail) return
    function center() {
      const active = rail?.querySelector<HTMLElement>('[aria-current=true]')
      if (active && rail) rail.scrollLeft = active.offsetLeft - (rail.clientWidth - active.offsetWidth) / 2
    }
    center()
    const observer = new ResizeObserver(center)
    observer.observe(rail)
    return () => observer.disconnect()
  }, [file.id, count, index])
  useEffect(() => { if (last && autoLoad) loadMore?.() }, [last, autoLoad, loadMore])
  useLayoutEffect(() => {
    if (index === previousIndex.current) return
    directionRef.current = index > previousIndex.current ? 1 : -1
    previousIndex.current = index
  }, [index])
  const prefetchPaths: string[] = []
  for (const position of directionalPrefetchIndices(index, count, direction)) {
    const candidate = fileAt(position)
    if (candidate?.thumbnailVersion) prefetchPaths.push(thumbnailPath(candidate))
  }
  const prefetchKey = prefetchPaths.join('\n')
  useEffect(() => {
    const leases: ThumbnailLease[] = []
    if (prefetchKey) {
      for (const path of prefetchKey.split('\n')) {
        const lease = acquireThumbnail(path, 'prefetch')
        leases.push(lease)
        void lease.invalidated.then(() => lease.release())
      }
    }
    return () => { for (const lease of leases) lease.release() }
  }, [prefetchKey])

  async function favorite() {
    if (saving || starred === undefined) return
    setSaving(true)
    try {
      if (await onStar()) notify(starred ? 'Removed from Starred' : 'Added to Starred')
      else notify('Could not update star. Try again.', true)
    } catch { notify('Could not update star. Try again.', true) }
    finally { setSaving(false) }
  }
  async function download() {
    setDownloading(true)
    try { saveDownload(await apiBlob(`/files/${encodeURIComponent(file.id)}/download`), file.name) }
    catch { notify('Could not download this file.', true) }
    finally { setDownloading(false) }
  }
  async function toggleFullscreen() {
    try {
      // A modal dialog cannot itself enter the Fullscreen API.
      if (document.fullscreenElement) await document.exitFullscreen()
      else {
        requestedFullscreen.current = true
        await document.documentElement.requestFullscreen()
      }
    } catch { notify('Fullscreen is unavailable.', true) }
  }

  return (
    <dialog ref={dialog} aria-labelledby={title} className="media-viewer" data-details={details}
      onCancel={event => { event.preventDefault(); if (details) closeDetails(); else close() }}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.target instanceof HTMLVideoElement || event.altKey || event.metaKey || event.ctrlKey) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          choose(index + (event.key === 'ArrowLeft' ? -1 : 1))
        } else if (!video && ['+', '=', '-', '0'].includes(event.key)) {
          event.preventDefault()
          resize(event.key === '0' ? 1 : zoom + (event.key === '-' ? -.5 : .5))
        }
      }}>
      <header>
        <div className="media-name" aria-live="polite">
          <h2 id={title} title={file.name}>{file.name}</h2><span>{caption}</span>
        </div>
        <div className="media-tools">
          <button type="button" aria-pressed={starred} aria-label={starred ? 'Remove star' : 'Add star'} disabled={saving || starred === undefined} onClick={favorite}>
            <Star size={18} fill={starred ? 'currentColor' : 'none'} />
          </button>
          {!video && <>
            <button type="button" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => resize(zoom - .5)}><ZoomOut size={18} /></button>
            <button type="button" aria-label="Zoom in" disabled={zoom >= 4} onClick={() => resize(zoom + .5)}><ZoomIn size={18} /></button>
          </>}
          <button type="button" ref={info} aria-label="File details" title="File details" aria-expanded={details} aria-controls={panelId} onClick={() => setDetails(!details)}><Info size={18} /></button>
          <button type="button" aria-label="Download" disabled={downloading} onClick={download}><Download size={18} /></button>
          {document.fullscreenEnabled && <button type="button" aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} onClick={toggleFullscreen}>
            {fullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
          </button>}
          <button type="button" aria-label="Close preview" onClick={close}><X size={20} /></button>
        </div>
      </header>
      <MediaStage boxes={details && overlay?.id === mediaKey ? overlay.boxes : []} key={mediaKey} file={file} zoom={zoom} resize={resize} step={delta => choose(index + delta)} />
      {multiple && <>
        <button type="button" className="media-prev" aria-label="Previous item" disabled={!index} onClick={() => choose(index - 1)}><ChevronLeft /></button>
        <button type="button" className="media-next" aria-label="Next item" disabled={last && !hasMore} onClick={() => choose(index + 1)}><ChevronRight /></button>
      </>}
      <div className="media-rail">
        {multiple && <div className="media-strip" ref={strip} role="group" aria-label="Media thumbnails">
          {filmstripIndices(index, count).map(position => {
            const thumb = fileAt(position)
            return <button type="button" key={thumb.id} title={thumb.name} aria-label={`View ${thumb.name}`}
              aria-current={index === position} onClick={() => choose(position)}>
              <FileCover file={thumb} />
            </button>
          })}
        </div>}
        <span>{index + 1} / {count}{hasMore ? '+' : ''}</span>
      </div>
      {details && <aside ref={panel} id={panelId} className="media-details bg-surface text-ink" aria-label="File details">
        <div className="flex items-center justify-between py-3">
          <h3 className="font-semibold text-base">File details</h3>
          <button type="button" aria-label="Close details" className="rounded-md p-2 hover:bg-inset" onClick={closeDetails}><X size={17}/></button>
        </div>
        <FileDetails file={file} onBoxes={onBoxes} />
      </aside>}
      {toast}
    </dialog>
  )
}

function MediaStage({ file, zoom, resize, step, boxes }: {
  boxes: DetailBox[]
  file: Media; zoom: number; resize: (zoom: number) => void; step: (delta: number) => void
}) {
  const [source, setSource] = useState('')
  const [ready, setReady] = useState(false)
  const [reduced, setReduced] = useState(false)
  const [failed, setFailed] = useState(false)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const image = useRef<HTMLImageElement>(null)
  const ambient = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const video = !reduced && file.mimeType?.startsWith('video/')
  const path = `/files/${encodeURIComponent(file.id)}`
  const thumbnail = thumbnailPath(file)

  useEffect(() => {
    if (reduced) return
    const controller = new AbortController()
    const { signal } = controller
    let active = true
    async function load() {
      try {
        const token = await apiFetch<{ path?: string; url: string }>(`${path}/preview-token`, { method: 'POST', signal })
        if (active && !signal.aborted) setSource(`${API_URL}${token.path ?? new URL(token.url).pathname}`)
      } catch {
        if (!active || signal.aborted) return
        setReady(false)
        setSource('')
        setReduced(true)
      }
    }
    void load()
    return () => { active = false; controller.abort() }
  }, [path, reduced])

  useLayoutEffect(() => {
    if (!reduced || failed) return
    let active = true
    let invalidated = false
    let lease: ThumbnailLease | undefined
    try {
      lease = acquireThumbnail(thumbnail, 'visible')
    } catch {
      setSource('')
      setFailed(true)
      return
    }
    const current = lease
    void current.invalidated.then(() => {
      if (!active) return
      invalidated = true
      active = false
      image.current?.removeAttribute('src')
      ambient.current?.getContext('2d')?.clearRect(0, 0, 72, 48)
      setReady(false)
      setSource('')
      setFailed(true)
      current.release()
    })
    if (current.url) {
      // Warm reduced thumbnail: present it before the first paint.
      setSource(current.url)
      setReady(true)
      void current.ready.then(
        () => undefined,
        () => {
          if (!active || invalidated) return
          setReady(false)
          setSource('')
          setFailed(true)
        },
      )
    } else {
      setSource('')
      void current.ready.then(
        url => {
          if (!active || invalidated || current.url !== url) return
          setSource(url)
        },
        () => {
          if (!active || invalidated) return
          setReady(false)
          setSource('')
          setFailed(true)
        },
      )
    }
    return () => {
      active = false
      if (!invalidated) current.release()
    }
  }, [thumbnail, reduced, failed])

  function fallback() {
    setReady(false)
    setSource('')
    if (reduced) setFailed(true)
    else setReduced(true)
  }
  function clamp(x: number, y: number) {
    const img = image.current
    if (img) setPan(constrainPan(img.clientWidth, img.clientHeight, img.naturalWidth, img.naturalHeight, zoom, x, y))
  }
  useLayoutEffect(() => {
    const img = image.current
    if (!img) return
    const observer = new ResizeObserver(() => setPan(previous => constrainPan(img.clientWidth, img.clientHeight, img.naturalWidth, img.naturalHeight, zoom, previous.x, previous.y)))
    observer.observe(img)
    if (zoom === 1) setPan({ x: 0, y: 0 })
    return () => observer.disconnect()
  }, [zoom, ready])

  return <>
    {!video && <canvas ref={ambient} width={72} height={48} className="media-ambient" aria-hidden="true" />}
    <div className="media-stage" data-ready={ready} data-zoomed={zoom > 1}>
      {failed ? <p role="alert">Unable to preview this file. Try downloading it instead.</p> : <>
        {!ready && <div className="media-placeholder" role="status"><span className="sr-only">Loading preview…</span></div>}
        {source && (video ? <video src={source} controls playsInline preload="metadata" aria-label={file.name} onLoadedMetadata={() => setReady(true)} onError={fallback} />
          : <img ref={image} src={source} alt={file.name} draggable={false} referrerPolicy="no-referrer" decoding="async"
            onLoad={async event => {
              const img = event.currentTarget
              await img.decode().catch(() => undefined)
              if (image.current !== img) return
              // Sample the displayed image; never request a second original for the backdrop.
              ambient.current?.getContext('2d')?.drawImage(img, 0, 0, 72, 48)
              setReady(true)
            }} onError={fallback} style={{ transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})` }}
            onPointerDown={event => {
              if (!event.isPrimary || event.button !== 0) return
              event.currentTarget.setPointerCapture(event.pointerId)
              drag.current = { x: event.clientX, y: event.clientY, left: pan.x, top: pan.y }
            }}
            onPointerMove={event => {
              const start = drag.current
              if (start && event.isPrimary && zoom > 1) clamp(start.left + event.clientX - start.x, start.top + event.clientY - start.y)
            }}
            onPointerCancel={() => { drag.current = null }}
            onPointerUp={event => {
              const start = drag.current
              if (!start || !event.isPrimary) return
              drag.current = null
              const dx = event.clientX - start.x, dy = event.clientY - start.y
              if (zoom === 1 && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1)
              else if (Math.hypot(dx, dy) < 6) resize(zoom === 1 ? 2 : 1)
            }} />)}
        {ready && image.current && boxes.length > 0 && <svg className="absolute inset-0 h-full w-full pointer-events-none" aria-hidden="true"
          viewBox={`0 0 ${image.current.naturalWidth} ${image.current.naturalHeight}`} style={{ transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})` }}>
          {boxes.map(({ box: [left, top, right, bottom] }, i) => <rect key={i} x={`${left * 100}%`} y={`${top * 100}%`}
            width={`${(right - left) * 100}%`} height={`${(bottom - top) * 100}%`} stroke="#99edb9" strokeWidth={2} fill="none" vectorEffect="non-scaling-stroke" />)}
        </svg>}
        {ready && (reduced || zoom > 1) && <span className="media-info" role="status">
          {reduced ? 'Thumbnail only · Original preview unavailable' : `${Math.round(zoom * 100)}%`}
        </span>}
      </>}
    </div>
  </>
}
