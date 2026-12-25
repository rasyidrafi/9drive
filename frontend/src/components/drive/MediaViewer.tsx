import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, Info, Maximize, Minimize, Crop, Star, X, ZoomIn, ZoomOut } from 'lucide-react'
import { apiBlob } from '@/lib/api'
import { acquireThumbnail, type ThumbnailLease } from '@/lib/thumbnail-cache'
import { thumbnailPath, thumbnailReuse } from '@/lib/thumbnail-policy'
import { acquireMedium, mediumPath } from '@/lib/medium-cache'
import { requestPreviewAccess, type PreviewAccess } from '@/lib/media-access'
import { useInitialVideoSources, useMediaManifest, type MediaManifest } from '@/lib/media-manifest'
import { getStoredUser, onSessionChange } from '@/lib/auth'
import { constrainPan, filmstripIndices } from '@/lib/media-viewer'
import { saveDownload } from '@/lib/save-download'
import { useToast } from '@/components/ui/toast'
import { ThumbnailWorkflow, type ThumbnailRequest } from './ThumbnailWorkflow'
import { useThumbnailPresentation } from '@/lib/thumbnail-presentation'
import { FileCover } from './FileCover'
import { FileDetails } from './FileDetailsDrawer'
import { SharedVideoPlayer } from './SharedVideoPlayer'
import { layoutBoxes, type DetailBox } from '@/lib/detail-box'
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
  const [editing, setEditing] = useState<ThumbnailRequest & { key: string }>()
  useEffect(() => { setEditing(undefined) }, [mediaKey])
  const editingNow = editing?.key === mediaKey
  const captureRef = useRef<(() => boolean) | null>(null)
  const cropButton = useRef<HTMLButtonElement>(null)
  const [savingThumbnail, setSavingThumbnail] = useState(false)
  const closeEditor = useCallback(() => {
    setEditing(undefined)
    setSavingThumbnail(false)
    cropButton.current?.focus({ preventScroll: true })
  }, [])
  const editThumbnail = useCallback((action: ThumbnailRequest['action'], frame?: ThumbnailRequest['frame']) => {
    const player = dialog.current?.querySelector('video')
    if (player && !player.paused) player.pause()
    // Video.js fullscreen excludes the viewer sidebar. Return to the viewer first.
    if (document.fullscreenElement && dialog.current?.contains(document.fullscreenElement)) {
      void document.exitFullscreen().catch(() => {})
    }
    setEditing({ action, frame, key: mediaKey })
  }, [mediaKey])
  const notifyRef = useRef(notify)
  const currentKey = useRef(mediaKey)
  useLayoutEffect(() => { notifyRef.current = notify; currentKey.current = mediaKey })
  const report = useCallback((message: string, error?: boolean) => {
    if (dialog.current && currentKey.current === mediaKey) notifyRef.current(message, error)
  }, [mediaKey])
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
  const cropLabel = video ? 'Use current frame as thumbnail' : 'Reposition thumbnail'
  function toggleCrop() {
    if (editingNow) closeEditor()
    else if (!video) editThumbnail('position')
    else if (!captureRef.current?.()) report('Wait for the video frame to load, then try again.', true)
  }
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
  }, [file.id, count, index, editingNow])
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
  // Only the immediate neighbour in the current direction is eligible, and
  // videos never cause speculative body or playback-token requests.
  const adjacentIndex = index + direction
  const adjacent = adjacentIndex >= 0 && adjacentIndex < count ? fileAt(adjacentIndex) : undefined
  const mediumPrefetch = thumbnailReuse && adjacent?.thumbnailVersion && adjacent.mimeType?.startsWith('image/')
    ? mediumPath(adjacent) : ''
  useEffect(() => {
    if (!mediumPrefetch) return
    const lease = acquireMedium(mediumPrefetch, 'prefetch')
    void lease.invalidated.then(() => lease.release())
    return () => lease.release()
  }, [mediumPrefetch])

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
    <dialog ref={dialog} aria-labelledby={title} className="media-viewer" data-details={details || editingNow} data-editing={editingNow}
      onCancel={event => { if (event.target !== event.currentTarget) return; event.preventDefault(); if (editingNow) { if (!savingThumbnail) closeEditor() } else if (details) closeDetails(); else close() }}
      onKeyDown={event => {
        event.stopPropagation()
        if (editingNow) return
        if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable="true"], [data-media-player]')) return
        if (event.altKey || event.metaKey || event.ctrlKey) return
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
          {!video && !editingNow && <>
            <button type="button" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => resize(zoom - .5)}><ZoomOut size={18} /></button>
            <button type="button" aria-label="Zoom in" disabled={zoom >= 4} onClick={() => resize(zoom + .5)}><ZoomIn size={18} /></button>
          </>}
          <button type="button" ref={cropButton} aria-label={cropLabel} title={cropLabel}
            aria-expanded={editingNow} disabled={savingThumbnail} onClick={toggleCrop}>
            <Crop size={18} />
          </button>
          <button type="button" ref={info} disabled={savingThumbnail} aria-label="File details" title="File details" aria-expanded={details && !editingNow} aria-controls={panelId} onClick={() => {
            if (editingNow) { closeEditor(); setDetails(true) } else setDetails(!details)
          }}><Info size={18} /></button>
          <button type="button" aria-label="Download" disabled={downloading} onClick={download}><Download size={18} /></button>
          {document.fullscreenEnabled && <button type="button" aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} onClick={toggleFullscreen}>
            {fullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
          </button>}
          <button type="button" aria-label="Close preview" disabled={savingThumbnail} onClick={close}><X size={20} /></button>
        </div>
      </header>
      <MediaStage captureRef={captureRef} edit={editingNow ? editing : undefined} closeEditor={closeEditor} report={report} onSaving={setSavingThumbnail}
        onThumbnailAction={editThumbnail} boxes={details && overlay?.id === mediaKey ? overlay.boxes : []} key={mediaKey} file={file} zoom={zoom} resize={resize}
        step={delta => choose(index + delta)} canPrevious={index > 0} canNext={!last || !!hasMore} />
      {multiple && !editingNow && <>
        <button type="button" className="media-prev" aria-label="Previous item" disabled={!index} onClick={() => choose(index - 1)}><ChevronLeft /></button>
        <button type="button" className="media-next" aria-label="Next item" disabled={last && !hasMore} onClick={() => choose(index + 1)}><ChevronRight /></button>
      </>}
      <div className="media-rail" hidden={editingNow}>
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
      {details && !editingNow && <aside ref={panel} id={panelId} className="media-details bg-surface text-ink" aria-label="File details">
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

function MediaStage({ file, zoom, resize, step, boxes, canNext, canPrevious, onThumbnailAction, edit, closeEditor, report, onSaving, captureRef }: {
  captureRef: React.RefObject<(() => boolean) | null>
  edit?: ThumbnailRequest
  closeEditor: () => void
  report: (message: string, error?: boolean) => void
  onSaving: (saving: boolean) => void
  onThumbnailAction: (action: ThumbnailRequest['action'], frame?: ThumbnailRequest['frame']) => void
  boxes: DetailBox[]
  file: Media; zoom: number; resize: (zoom: number) => void; step: (delta: number) => void
  canNext: boolean; canPrevious: boolean
}) {
  const video = !!file.mimeType?.startsWith('video/')
  const presentation = useThumbnailPresentation(file)
  const thumbnail = thumbnailPath({ id: file.id, thumbnailVersion: presentation.thumbnailVersion ?? file.thumbnailVersion })
  const medium = mediumPath(file)
  const [thumb, setThumb] = useState('')
  const [thumbReady, setThumbReady] = useState(false)
  const [preview, setPreview] = useState('')
  const [previewReady, setPreviewReady] = useState(false)
  const [mediumFailed, setMediumFailed] = useState(false)
  const [wantOriginal, setWantOriginal] = useState(false)
  const [access, setAccess] = useState<PreviewAccess>()
  const [accessFailed, setAccessFailed] = useState(false)
  const [originalReady, setOriginalReady] = useState(false)
  const [originalFailed, setOriginalFailed] = useState(false)
  const [invalidated, setInvalidated] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const image = useRef<HTMLImageElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const ambient = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const controllers = useRef(new Set<AbortController>())
  const stopped = useRef(false)
  const paintedRank = useRef(0)
  const manifest = useMediaManifest(video ? access?.url : undefined, presentation.thumbnailVersion)
  const manifestSources = manifest as Partial<MediaManifest>
  const initialVideo = useInitialVideoSources(video ? access?.url : undefined, manifest)

  const invalidate = useCallback(() => {
    stopped.current = true
    for (const controller of controllers.current) controller.abort()
    image.current?.removeAttribute('src')
    stage.current?.querySelectorAll('img, iframe').forEach(element => element.removeAttribute('src'))
    stage.current?.querySelectorAll('video').forEach(element => {
      try { element.pause() } catch { /* Already detached. */ }
      element.removeAttribute('src')
      try { element.load() } catch { /* Already detached. */ }
    })
    ambient.current?.getContext('2d')?.clearRect(0, 0, 72, 48)
    setThumb(''); setPreview(''); setAccess(undefined); setInvalidated(true)
  }, [])
  useEffect(() => {
    stopped.current = false
    const unsubscribe = onSessionChange(invalidate)
    return () => {
      stopped.current = true
      unsubscribe()
      for (const controller of controllers.current) controller.abort()
      controllers.current.clear()
    }
  }, [invalidate])

  // Take the visible thumbnail lease immediately, independently of the
  // medium image or playback token. A warm lease paints before first frame.
  useLayoutEffect(() => {
    if (invalidated) return
    let active = true
    let delivered = false
    let lease: ThumbnailLease
    try { lease = acquireThumbnail(thumbnail, 'visible') } catch { return }
    const current = lease
    void current.invalidated.then(() => {
      if (!active) return
      setThumb(''); setThumbReady(false)
      if (delivered) invalidate()
      current.release()
    })
    if (current.url) {
      delivered = true
      setThumb(current.url); setThumbReady(true)
    }
    void current.ready.then(url => {
      if (!active || current.url !== url) return
      delivered = true
      setThumb(url)
    }, error => {
      if (active && (error?.name === 'AbortError' || error?.code === 'THUMBNAIL_VERSION_STALE' || error?.status === 409)) invalidate()
    })
    return () => { active = false; current.release() }
  }, [thumbnail, invalidated, invalidate])

  useLayoutEffect(() => {
    if (video || invalidated || mediumFailed) return
    let active = true
    let delivered = false
    let lease: ThumbnailLease
    try { lease = acquireMedium(medium, 'visible') } catch { setMediumFailed(true); return }
    const current = lease
    void current.invalidated.then(() => {
      if (!active) return
      setPreview(''); setPreviewReady(false)
      if (delivered) invalidate()
      current.release()
    })
    if (current.url) {
      delivered = true
      setPreview(current.url); setPreviewReady(true)
    }
    void current.ready.then(url => {
      if (!active || current.url !== url) return
      delivered = true
      setPreview(url)
    }, error => {
      if (!active) return
      if (error?.name === 'AbortError' || error?.code === 'THUMBNAIL_VERSION_STALE' || error?.status === 409) invalidate()
      else setMediumFailed(true)
    })
    return () => { active = false; current.release() }
  }, [medium, video, invalidated, mediumFailed, invalidate])

  useEffect(() => { if (zoom > 1) setWantOriginal(true) }, [zoom])
  const needOriginal = video || wantOriginal || mediumFailed
  useEffect(() => {
    if (!needOriginal || invalidated) return
    const controller = new AbortController()
    controllers.current.add(controller)
    void requestPreviewAccess(file.id, controller.signal).then(result => {
      if (!controller.signal.aborted && !stopped.current) { setAccess(result); setAccessFailed(false) }
    }, () => {
      if (!controller.signal.aborted && !stopped.current) setAccessFailed(true)
    }).finally(() => controllers.current.delete(controller))
    return () => { controller.abort(); controllers.current.delete(controller) }
  }, [file.id, needOriginal, invalidated, attempt])

  const refresh = useCallback(async () => {
    if (stopped.current) throw new Error('Preview closed')
    const controller = new AbortController()
    controllers.current.add(controller)
    try {
      const fresh = await requestPreviewAccess(file.id, controller.signal)
      if (stopped.current || controller.signal.aborted) throw new Error('Preview closed')
      if (fresh.version !== access?.version) throw new Error('The file has been replaced. Reopen it to continue.')
      return fresh.url
    } finally { controllers.current.delete(controller) }
  }, [file.id, access?.version])

  function retry() {
    setWantOriginal(true); setAccess(undefined); setAccessFailed(false)
    setOriginalReady(false); setOriginalFailed(false); setAttempt(value => value + 1)
  }
  function clamp(x: number, y: number) {
    const img = image.current
    if (img) setPan(constrainPan(img.clientWidth, img.clientHeight, img.naturalWidth, img.naturalHeight, zoom, x, y))
  }
  const rank = originalReady ? 3 : previewReady ? 2 : thumbReady ? 1 : 0
  useLayoutEffect(() => {
    const img = image.current
    if (!img) return
    const observer = new ResizeObserver(() => setPan(previous => constrainPan(img.clientWidth, img.clientHeight, img.naturalWidth, img.naturalHeight, zoom, previous.x, previous.y)))
    observer.observe(img)
    if (zoom === 1) setPan({ x: 0, y: 0 })
    return () => observer.disconnect()
  }, [zoom, rank])

  function layer(src: string, layerRank: number, loaded: boolean) {
    if (!src) return null
    function failed(img: HTMLImageElement) {
      if (stopped.current || !img.isConnected || img.getAttribute('src') !== src) return
      if (layerRank === 1) { setThumb(''); setThumbReady(false) }
      else if (layerRank === 2) { setPreview(''); setPreviewReady(false); setMediumFailed(true) }
      else { setOriginalReady(false); setOriginalFailed(true) }
    }
    return <img key={layerRank} ref={element => { if (element && layerRank === rank) image.current = element }}
      className="media-image-layer" data-visible={loaded && layerRank === rank} data-current={layerRank === rank}
      src={src} alt={layerRank === rank ? file.name : ''} aria-hidden={layerRank !== rank} draggable={false}
      referrerPolicy="no-referrer" decoding="async" style={{ transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})` }}
      onLoad={async event => {
        const img = event.currentTarget
        const expected = img.getAttribute('src')
        try { await img.decode() } catch { failed(img); return }
        if (stopped.current || !img.isConnected || img.getAttribute('src') !== expected) return
        if (layerRank >= paintedRank.current) {
          paintedRank.current = layerRank
          ambient.current?.getContext('2d')?.drawImage(img, 0, 0, 72, 48)
        }
        if (layerRank === 1) setThumbReady(true)
        else if (layerRank === 2) setPreviewReady(true)
        else { setOriginalReady(true); setOriginalFailed(false) }
      }} onError={event => failed(event.currentTarget)}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, y: event.clientY, left: pan.x, top: pan.y }
      }} onPointerMove={event => {
        const start = drag.current
        if (start && event.isPrimary && zoom > 1) clamp(start.left + event.clientX - start.x, start.top + event.clientY - start.y)
      }} onPointerCancel={() => { drag.current = null }} onPointerUp={event => {
        const start = drag.current
        if (!start || !event.isPrimary) return
        drag.current = null
        const dx = event.clientX - start.x, dy = event.clientY - start.y
        if (zoom === 1 && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1)
        else if (Math.hypot(dx, dy) < 6) resize(zoom === 1 ? 2 : 1)
      }} />
  }

  let accountId: string | undefined
  try { accountId = getStoredUser()?.id } catch { /* unavailable outside a private session */ }
  return <>
    {!video && <canvas ref={ambient} width={72} height={48} className="media-ambient" aria-hidden="true" />}
    <div ref={stage} inert={!!edit} className="media-stage" data-ready={!!rank || (video && !!access && !!initialVideo)} data-zoomed={zoom > 1}>
      {invalidated ? <p role="alert">This preview is no longer available. Close and reopen it to try again.</p> : <>
        {!rank && !(video && access && initialVideo) && !accessFailed && <div className="media-placeholder" role="status"><span className="sr-only">Loading preview…</span></div>}
        {video ? <>
          {(!access || !initialVideo) && thumb && <img className="media-video-poster" data-visible={thumbReady} src={thumb} alt="" referrerPolicy="no-referrer"
            onLoad={() => setThumbReady(true)} onError={() => { setThumb(''); setThumbReady(false) }} />}
          {access && initialVideo && <SharedVideoPlayer captureRef={captureRef} onThumbnailAction={onThumbnailAction} src={access.url} hls={initialVideo.hls} poster={(manifestSources.poster ?? thumb) || undefined}
            storyboard={manifestSources.storyboard} title={file.name} resumeKey={`${file.id}:${access.version}`}
            accountId={accountId} driveUrl={access.driveUrl} directUrl={initialVideo.remux ?? access.directUrl} onRefresh={refresh}
            onPrevious={canPrevious ? () => step(-1) : undefined} onNext={canNext ? () => step(1) : undefined} />}
        </> : <>
          {layer(thumb, 1, thumbReady)}
          {layer(preview, 2, previewReady)}
          {layer(access?.url ?? '', 3, originalReady)}
          {rank > 0 && boxes.length > 0 && <DetectionOverlay key={rank} image={image} boxes={boxes} zoom={zoom} pan={pan} />}
          {rank > 0 && (zoom > 1 || !needOriginal) && <div className="media-info">
            {zoom > 1 && <span>{Math.round(zoom * 100)}% </span>}
            {!needOriginal && <button type="button" onClick={() => setWantOriginal(true)}>Show original</button>}
          </div>}
        </>}
        {(accessFailed || originalFailed) && <div className="media-error" role="alert">Unable to {video ? 'open video' : 'load original preview'}. <button type="button" onClick={retry}>Retry</button></div>}
      </>}
    </div>
    {edit && <ThumbnailWorkflow fileId={file.id} action={edit.action} frame={edit.frame}
      imageSrc={video ? undefined : originalReady ? access?.url : previewReady ? preview : undefined}
      close={closeEditor} report={report} onSaving={onSaving} />}
  </>
}

function DetectionOverlay({ image, boxes, zoom, pan }: {
  image: { current: HTMLImageElement | null }; boxes: DetailBox[]; zoom: number; pan: { x: number; y: number }
}) {
  const [size, setSize] = useState({ width: 0, height: 0, aspect: 1 })
  useLayoutEffect(() => {
    const img = image.current
    if (!img) return
    const measure = () => setSize({ width: img.clientWidth, height: img.clientHeight, aspect: img.naturalWidth / img.naturalHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(img)
    return () => observer.disconnect()
  }, [image])
  const items = layoutBoxes(boxes, size.width, size.height, size.aspect, zoom, pan)
  return <div aria-hidden="true" className="absolute inset-0 pointer-events-none select-none">
    <svg className="absolute inset-0 h-full w-full" fill="none">
      {items.map(({ index, color, x, y, width, height }) => <rect key={index} x={x} y={y}
        width={width} height={height} stroke={color} strokeWidth={2} />)}
    </svg>
    {items.map(({ index, color, tag, text }) => <span key={index}
      className="absolute truncate rounded px-1.5 text-left text-xs leading-5 font-semibold shadow-sm"
      style={{ left: tag.x, top: tag.y, maxWidth: tag.width, background: color, color: '#10241e' }}>{text}</span>)}
  </div>
}
