import { useEffect, useRef, useState } from 'react'
import { Bone, Skeleton } from '@/components/ui/skeleton'
import { useParams } from 'react-router-dom'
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

function PublicImage({ file, previewUrl }: { file: PublicFile; previewUrl: string }) {
  const manifest = useMediaManifest(previewUrl)
  const sources = manifest as Partial<MediaManifest>
  const [wantOriginal, setWantOriginal] = useState(false)
  const [mediumFailed, setMediumFailed] = useState(false)
  const [originalFailed, setOriginalFailed] = useState(false)
  const [ready, setReady] = useState({ poster: '', medium: '', original: '' })
  const [attempt, setAttempt] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const active = useRef(true)
  const image = useRef<HTMLImageElement>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  useEffect(() => { if (zoom > 1) setWantOriginal(true); else setPan({ x: 0, y: 0 }) }, [zoom])

  const poster = sources.poster ?? ''
  const medium = !mediumFailed ? sources.image ?? '' : ''
  const terminal = ['ready', 'failed', 'original', 'unavailable'].includes(manifest.state)
  const original = wantOriginal || mediumFailed || (terminal && !medium) ? previewUrl : ''
  const rank = original && ready.original === original ? 3 : medium && ready.medium === medium ? 2 : poster && ready.poster === poster ? 1 : 0
  function layer(src: string, name: 'poster' | 'medium' | 'original', layerRank: number) {
    if (!src) return null
    function failed(img: HTMLImageElement) {
      if (!active.current || !img.isConnected || img.getAttribute('src') !== src) return
      if (name === 'medium') setMediumFailed(true)
      else if (name === 'original') setOriginalFailed(true)
    }
    return <img key={`${name}:${attempt}`} className="folio-public-image-layer" data-visible={rank === layerRank} data-current={rank === layerRank}
      ref={element => { if (element && rank === layerRank) image.current = element }} src={src}
      alt={rank === layerRank ? file.name : ''} aria-hidden={rank !== layerRank} draggable={false} decoding="async" referrerPolicy="no-referrer"
      style={{ transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})` }}
      onLoad={async event => {
        const img = event.currentTarget, expected = img.getAttribute('src')
        try { await img.decode() } catch { failed(img); return }
        if (!active.current || !img.isConnected || img.getAttribute('src') !== expected) return
        setReady(value => ({ ...value, [name]: src }))
        if (name === 'original') setOriginalFailed(false)
      }} onError={event => failed(event.currentTarget)}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || zoom <= 1) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, y: event.clientY, left: pan.x, top: pan.y }
      }} onPointerMove={event => {
        const start = drag.current, img = image.current
        if (start && img && event.isPrimary) setPan(constrainPan(img.clientWidth, img.clientHeight, img.naturalWidth, img.naturalHeight, zoom,
          start.left + event.clientX - start.x, start.top + event.clientY - start.y))
      }} onPointerUp={() => { drag.current = null }} onPointerCancel={() => { drag.current = null }} />
  }
  return <div className="folio-public-media folio-public-image">
    {layer(poster, 'poster', 1)}
    {layer(medium, 'medium', 2)}
    {layer(original, 'original', 3)}
    {!rank && !originalFailed && <div className="folio-public-loading"><Skeleton variant="preview" label="Loading preview…" /></div>}
    <div className="folio-public-image-tools" role="group" aria-label="Image preview controls">
      <button type="button" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => setZoom(value => Math.max(1, value - .5))}>−</button>
      <span>{Math.round(zoom * 100)}%</span>
      <button type="button" aria-label="Zoom in" disabled={zoom >= 4} onClick={() => setZoom(value => Math.min(4, value + .5))}>+</button>
      {!original && <button type="button" onClick={() => setWantOriginal(true)}>Show original</button>}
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
      : sources.poster ? <img src={sources.poster} alt="" referrerPolicy="no-referrer" />
        : <div className="folio-public-loading"><Skeleton variant="preview" label="Loading video…" /></div>}
  </div>
}

function FilePreview({ file, previewUrl, downloadUrl, embed }: {
  file: PublicFile; previewUrl: string; downloadUrl: string; embed: boolean
}) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadOffice, setLoadOffice] = useState(false)
  const kind = getPreviewKind(file.mimeType)

  if (!kind || status === 'error') {
    return <div className="folio-public-fallback">
      <ResourceState icon={FileText} title="Preview unavailable" error={status === 'error'}
        description={status === 'error' ? 'This file could not be displayed. Try downloading it instead.' : 'Download this file to open it on your device.'} />
      {embed && <DownloadLink url={downloadUrl} />}
    </div>
  }

  if (kind === 'office' && !loadOffice) {
    return <div className="folio-public-fallback">
      <ResourceState icon={FileText} title="Office document" description="Loading this preview lets Microsoft’s viewer access the shared file. You can download it without using the viewer." />
      <div className="flex flex-wrap justify-center gap-2">
        <Button type="button" variant="outline" onClick={() => setLoadOffice(true)}>Load Office preview</Button>
        {embed && <DownloadLink url={downloadUrl} />}
      </div>
    </div>
  }

  if (kind === 'office' || kind === 'document') {
    // The Office viewer fetches server-side and needs an absolute URL when API_URL is relative.
    const src = kind === 'office' ? officeViewerUrl(new URL(previewUrl, window.location.href).href) : previewUrl
    return <iframe className="folio-public-document" src={src} title={file.name} referrerPolicy="no-referrer" onError={() => setStatus('error')} />
  }

  return kind === 'image' ? <PublicImage file={file} previewUrl={previewUrl} /> : <PublicVideo file={file} previewUrl={previewUrl} />
}

function PublicFileView({ token, embed }: { token: string; embed: boolean }) {
  const path = `/public/files/${encodeURIComponent(token)}`
  const { data: file, pending, error, reload } = useDriveListing(path, loadPublicFile, 'Shared file unavailable.')
  const downloadUrl = `${API_URL}${path}/download`

  useEffect(() => {
    const oldTitle = document.title
    document.title = file ? `${file.name} | 9Drive` : 'Shared file | 9Drive'
    return () => { document.title = oldTitle }
  }, [file])

  const title = pending ? <Skeleton variant="inline" label="Loading file name…" /> : 'Shared file unavailable'
  const preview = file && <FilePreview file={file} previewUrl={`${API_URL}${path}/preview`} downloadUrl={downloadUrl} embed={embed} />
  const empty = pending ? <Skeleton variant="preview" label="Loading shared file…" /> : !file && <ResourceState icon={error ? Link2Off : Link2}
    title="Unable to open this link" error={!!error}
    description={!pending ? 'The link may have expired, been turned off, or the file may no longer be available.' : undefined}
    onRetry={error ? () => void reload() : undefined} />

  return <div className={`folio-public-view${embed ? ' is-embed' : ''}`}>
    <meta name="referrer" content="no-referrer" />
    {embed ? <main className="folio-public-embed" aria-label="Shared file preview">{file ? preview : empty}</main> : <>
      <header className="folio-public-masthead">
        <div className="folio-container">
          <span className="folio-public-brand"><BrandLogo /> <span aria-hidden="true">9Drive</span></span>
          <span className="folio-public-caption"><Link2 size={16} aria-hidden="true" />Public link</span>
        </div>
      </header>
      <main className="folio-container">
        <PageHeader title={file?.name ?? title}
          description={file ? `${formatBytes(file.sizeBytes)} · Uploaded ${formatDate(file.createdAt)}` : pending ? <Bone w={220} h={20} /> : undefined}
          actions={pending ? <><Bone w={144} h={40} /><Bone w={122} h={40} /></> : file && <>
            <a className="folio-public-action" href={`${path}/embed`} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={16} aria-hidden="true" />Open embed<span className="sr-only"> (new tab)</span>
            </a>
            <DownloadLink url={downloadUrl} />
          </>} />
        {file || pending ? <section className="folio-public-panel" aria-label="File preview">{file ? preview : empty}</section>
          : <div className="folio-public-empty">{empty}</div>}
      </main>
    </>}
  </div>
}

export function PublicFilePage({ embed = false }: { embed?: boolean }) {
  const { token } = useParams()
  return token ? <PublicFileView key={token} token={token} embed={embed} /> : <main className="folio-container">
    <PageHeader title="Shared file unavailable" />
    <ResourceState icon={Link2Off} title="This link is missing its file address" error />
  </main>
}
