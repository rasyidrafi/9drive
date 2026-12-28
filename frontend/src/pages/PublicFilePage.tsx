import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { Bone, Skeleton } from '@/components/ui/skeleton'
import { useParams } from 'react-router'
import { Download, ExternalLink, FileText, Link2, Link2Off } from 'lucide-react'
import { BrandLogo } from '@/components/drive/BrandLogo'
import { PageHeader } from '@/components/drive/PageHeader'
import { SharedVideoPlayer } from '@/components/drive/SharedVideoPlayer'
import { Button } from '@/components/ui/button'
import { API_URL, apiFetch, formatBytes, formatDate } from '@/lib/api'
import { getPreviewKind, officeViewerUrl } from '@/lib/preview'
import { useInitialVideoSources, useMediaManifest, type MediaManifest } from '@/lib/media-manifest'
import { constrainPan } from '@/lib/media-viewer'
import { useDriveListing } from '@/lib/use-drive-listing'
import { ResourceState } from '@/components/drive/ResourceUI'
import './folio-public-file.css'

type PublicFile = { name: string; mimeType: string; sizeBytes: string; createdAt: string }
type ImageLayerName = 'poster' | 'medium' | 'original'
const FIT_ZOOM = 1
const MAX_IMAGE_ZOOM = 4
const IMAGE_ZOOM_STEP = 0.5
const PERCENT_PER_RATIO = 100

function loadPublicFile(path: string, signal: AbortSignal) {
  return apiFetch<{ file: PublicFile }>(path, {
    signal, skipAuth: true, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
  }).then(({ file }) => file)
}

function DownloadLink({ url }: { url: string }) {
  return <a className="folio-public-action is-primary" href={url} download referrerPolicy="no-referrer">
    <Download size={17} aria-hidden="true" />Download
  </a>
}

const centeredPan = { left: 0, top: 0 }

function usePublicImagePan(zoom: number) {
  const [pan, setPan] = useState(centeredPan)
  const currentImage = useRef<HTMLImageElement>(null)
  const drag = useRef<{ clientX: number; clientY: number; left: number; top: number } | null>(null)
  function onPointerDown(event: PointerEvent<HTMLImageElement>) {
    if (!event.isPrimary || event.button !== 0 || zoom <= FIT_ZOOM) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { clientX: event.clientX, clientY: event.clientY, ...pan }
  }
  function onPointerMove(event: PointerEvent<HTMLImageElement>) {
    const start = drag.current
    const img = currentImage.current
    if (!start || !img || !event.isPrimary) return
    const { left, top } = constrainPan({
      width: img.clientWidth,
      height: img.clientHeight,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      zoom,
      offsetX: start.left + event.clientX - start.clientX,
      offsetY: start.top + event.clientY - start.clientY,
    })
    setPan({ left, top })
  }
  function stopDrag() { drag.current = null }
  return {
    setCurrentImage: (element: HTMLImageElement | null) => { if (element) currentImage.current = element },
    resetPan: () => setPan(centeredPan),
    transform: `translate(${pan.left}px,${pan.top}px) scale(${zoom})`,
    pointerHandlers: { onPointerDown, onPointerMove, onPointerUp: stopDrag, onPointerCancel: stopDrag },
  }
}

function publicImageSources({ manifest, previewUrl, mediumFailed, wantOriginal }: {
  manifest: ReturnType<typeof useMediaManifest>; previewUrl: string; mediumFailed: boolean; wantOriginal: boolean
}): Map<ImageLayerName, string> {
  const sources = manifest as Partial<MediaManifest>
  const poster = sources.poster ?? ''
  const medium = !mediumFailed ? sources.image ?? '' : ''
  const terminal = ['ready', 'failed', 'original', 'unavailable'].includes(manifest.state)
  const original = wantOriginal || mediumFailed || (terminal && medium === '') ? previewUrl : ''
  return new Map([['poster', poster], ['medium', medium], ['original', original]])
}

function PublicImageLayer({ src, visible, alt, transform, pointerHandlers, setCurrentImage, onReady, onFailed }: {
  src: string; visible: boolean; alt: string; transform: string
  pointerHandlers: ReturnType<typeof usePublicImagePan>['pointerHandlers']
  setCurrentImage: (element: HTMLImageElement | null) => void; onReady: () => void; onFailed: () => void
}) {
  function matchesSource(img: HTMLImageElement) {
    return img.isConnected && img.getAttribute('src') === src
  }
  function failed(img: HTMLImageElement) { if (matchesSource(img)) onFailed() }
  async function decodeImage(img: HTMLImageElement) {
    try { await img.decode() } catch { failed(img); return }
    if (matchesSource(img)) onReady()
  }
  if (src === '') return null
  return <img className="folio-public-image-layer" data-visible={visible} data-current={visible} src={src} ref={visible ? setCurrentImage : undefined}
    alt={visible ? alt : ''} aria-hidden={!visible} draggable={false} decoding="async" referrerPolicy="no-referrer"
    style={{ transform }} onLoad={event => void decodeImage(event.currentTarget)} onError={event => failed(event.currentTarget)}
    {...pointerHandlers} />
}

function PublicImage({ file, previewUrl }: { file: PublicFile; previewUrl: string }) {
  const manifest = useMediaManifest(previewUrl)
  const [wantOriginal, setWantOriginal] = useState(false)
  const [mediumFailed, setMediumFailed] = useState(false)
  const [originalFailed, setOriginalFailed] = useState(false)
  const [ready, setReady] = useState(new Map<ImageLayerName, string>())
  const [attempt, setAttempt] = useState(0)
  const [zoom, setZoom] = useState(FIT_ZOOM)
  const pan = usePublicImagePan(zoom)
  const sources = publicImageSources({ manifest, previewUrl, mediumFailed, wantOriginal })
  const layers = [...sources]
  const visibleLayer = layers.reduce<ImageLayerName | undefined>((visible, [name, src]) =>
    src !== '' && ready.get(name) === src ? name : visible, undefined)
  function changeZoom(next: number) {
    setZoom(next)
    if (next > FIT_ZOOM) setWantOriginal(true)
    else pan.resetPan()
  }
  function markReady(name: ImageLayerName, src: string) {
    setReady(value => new Map(value).set(name, src))
    if (name === 'original') setOriginalFailed(false)
  }
  function markFailed(name: string) {
    if (name === 'medium') setMediumFailed(true)
    if (name === 'original') setOriginalFailed(true)
  }
  return <div className="folio-public-media folio-public-image">
    {layers.map(([name, src]) => <PublicImageLayer key={`${name}:${attempt}`} src={src} visible={visibleLayer === name}
      alt={file.name} transform={pan.transform} pointerHandlers={pan.pointerHandlers} setCurrentImage={pan.setCurrentImage}
      onReady={() => markReady(name, src)} onFailed={() => markFailed(name)} />)}
    {visibleLayer === undefined && !originalFailed && <div className="folio-public-loading"><Skeleton variant="preview" label="Loading preview…" /></div>}
    <div className="folio-public-image-tools" role="group" aria-label="Image preview controls">
      <button type="button" className="folio-public-zoom" aria-label="Zoom out" disabled={zoom <= FIT_ZOOM} onClick={() => changeZoom(Math.max(FIT_ZOOM, zoom - IMAGE_ZOOM_STEP))}>−</button>
      <span>{Math.round(zoom * PERCENT_PER_RATIO)}%</span>
      <button type="button" className="folio-public-zoom" aria-label="Zoom in" disabled={zoom >= MAX_IMAGE_ZOOM} onClick={() => changeZoom(Math.min(MAX_IMAGE_ZOOM, zoom + IMAGE_ZOOM_STEP))}>+</button>
      {sources.get('original') === '' && <button type="button" onClick={() => setWantOriginal(true)}>Show original</button>}
    </div>
    {originalFailed && <div className="folio-public-image-error" role="alert">Unable to load original preview. <button type="button" onClick={() => {
      setOriginalFailed(false); setAttempt(value => value + 1)
    }}>Retry</button></div>}
  </div>
}

function PublicVideo({ file, previewUrl }: { file: PublicFile; previewUrl: string }) {
  const manifest = useMediaManifest(previewUrl)
  const sources = manifest as Partial<MediaManifest>
  const initial = useInitialVideoSources(previewUrl, manifest)
  return <div className="folio-public-media">
    {initial ? <SharedVideoPlayer src={previewUrl} title={file.name} hls={initial.hls} directUrl={initial.remux} poster={sources.poster} storyboard={sources.storyboard} />
      : (sources.poster ?? '') !== '' ? <img src={sources.poster} alt="" referrerPolicy="no-referrer" />
        : <div className="folio-public-loading"><Skeleton variant="preview" label="Loading video…" /></div>}
  </div>
}

type FilePreviewProps = {
  file: PublicFile; previewUrl: string; downloadUrl: string; embed: boolean
}

function PreviewUnavailable({ downloadUrl, embed }: Pick<FilePreviewProps, 'downloadUrl' | 'embed'>) {
  return <div className="folio-public-fallback">
    <ResourceState icon={FileText} title="Preview unavailable" description="Download this file to open it on your device." />
    {embed && <DownloadLink url={downloadUrl} />}
  </div>
}

function PublicDocument({ file, previewUrl, downloadUrl, embed, office }: FilePreviewProps & { office: boolean }) {
  const [officeSrc, setOfficeSrc] = useState('')
  if (office && officeSrc === '') {
    return <div className="folio-public-fallback">
      <ResourceState icon={FileText} title="Office document" description="Loading this preview lets Microsoft’s viewer access the shared file. You can download it without using the viewer." />
      <div className="flex flex-wrap justify-center gap-2">
        {/* WHY: The Office viewer fetches server-side and needs an absolute URL when API_URL is relative. */}
        <Button type="button" variant="outline" onClick={() => setOfficeSrc(officeViewerUrl(new URL(previewUrl, window.location.href).href))}>Load Office preview</Button>
        {embed && <DownloadLink url={downloadUrl} />}
      </div>
    </div>
  }

  const viewer = <iframe className="folio-public-document" src={office ? officeSrc : previewUrl} title={file.name} referrerPolicy="no-referrer"
    sandbox={office ? 'allow-scripts allow-same-origin' : undefined} />
  return embed ? <div className="folio-public-document-embed">
    <div className="folio-public-document-actions"><DownloadLink url={downloadUrl} /></div>
    {viewer}
  </div> : viewer
}

function FilePreview(props: FilePreviewProps) {
  const { file, previewUrl, downloadUrl, embed } = props
  const kind = getPreviewKind(file.mimeType)
  if (kind === 'image') return <PublicImage file={file} previewUrl={previewUrl} />
  if (kind === 'video') return <PublicVideo file={file} previewUrl={previewUrl} />
  if (kind === 'office' || kind === 'document') return <PublicDocument {...props} office={kind === 'office'} />
  return <PreviewUnavailable downloadUrl={downloadUrl} embed={embed} />
}

function PublicFileHeader({ file, pending, path, downloadUrl }: {
  file?: PublicFile; pending: boolean; path: string; downloadUrl: string
}) {
  if (pending) return <PageHeader title={<Skeleton variant="inline" label="Loading file name…" />}
    description={<Bone w={220} h={20} />} actions={<><Bone w={144} h={40} /><Bone w={122} h={40} /></>} />
  if (!file) return <PageHeader title="Shared file unavailable" />
  return <PageHeader title={file.name} description={`${formatBytes(file.sizeBytes)} · Uploaded ${formatDate(file.createdAt)}`}
    actions={<>
      <a className="folio-public-action" href={`${path}/embed`} target="_blank" rel="noopener noreferrer">
        <ExternalLink size={16} aria-hidden="true" />Open embed<span className="sr-only"> (new tab)</span>
      </a>
      <DownloadLink url={downloadUrl} />
    </>} />
}

function PublicFileUnavailable({ hasError, reload }: { hasError: boolean; reload: () => void }) {
  return <ResourceState icon={hasError ? Link2Off : Link2} title="Unable to open this link" error={hasError}
    description="The link may have expired, been turned off, or the file may no longer be available."
    onRetry={hasError ? reload : undefined} />
}

function PublicFileView({ token, embed }: { token: string; embed: boolean }) {
  const path = `/public/files/${encodeURIComponent(token)}`
  const { data: file, pending, error, reload } = useDriveListing({ path, load: loadPublicFile, fallbackError: 'Shared file unavailable.' })
  const downloadUrl = `${API_URL}${path}/download`

  useEffect(() => {
    const oldTitle = document.title
    document.title = file ? `${file.name} | 9Drive` : 'Shared file | 9Drive'
    return () => { document.title = oldTitle }
  }, [file])

  const preview = file ? <FilePreview file={file} previewUrl={`${API_URL}${path}/preview`} downloadUrl={downloadUrl} embed={embed} />
    : pending ? <Skeleton variant="preview" label="Loading shared file…" />
      : <PublicFileUnavailable hasError={(error ?? '') !== ''} reload={() => void reload()} />

  return <div className={`folio-public-view${embed ? ' is-embed' : ''}`}>
    <meta name="referrer" content="no-referrer" />
    {embed ? <main className="folio-public-embed" aria-label="Shared file preview">{preview}</main> : <>
      <header className="folio-public-masthead">
        <div className="folio-container">
          <span className="folio-public-brand"><BrandLogo /> <span aria-hidden="true">9Drive</span></span>
          <span className="folio-public-caption"><Link2 size={16} aria-hidden="true" />Public link</span>
        </div>
      </header>
      <main className="folio-container">
        <PublicFileHeader file={file} pending={pending} path={path} downloadUrl={downloadUrl} />
        {file || pending ? <section className="folio-public-panel" aria-label="File preview">{preview}</section>
          : <div className="folio-public-empty">{preview}</div>}
      </main>
    </>}
  </div>
}

export function PublicFilePage({ embed = false }: { embed?: boolean }) {
  const { token } = useParams()
  return token !== undefined && token !== '' ? <PublicFileView key={token} token={token} embed={embed} /> : <main className="folio-container">
    <PageHeader title="Shared file unavailable" />
    <ResourceState icon={Link2Off} title="This link is missing its file address" error />
  </main>
}
