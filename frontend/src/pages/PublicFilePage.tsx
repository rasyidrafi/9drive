import { useEffect, useState } from 'react'
import { Bone, Skeleton } from '@/components/ui/skeleton'
import { useParams } from 'react-router-dom'
import { Download, ExternalLink, FileText, Link2, Link2Off } from 'lucide-react'
import { BrandLogo } from '@/components/drive/BrandLogo'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { API_URL, apiFetch, formatBytes, formatDate } from '@/lib/api'
import { getPreviewKind, officeViewerUrl } from '@/lib/preview'
import { useDriveListing } from '@/lib/use-drive-listing'
import { ResourceState } from './folio-resource-ui'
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

  return <div className="folio-public-media">
    {kind === 'image'
      ? <img src={previewUrl} alt={file.name} referrerPolicy="no-referrer" onLoad={() => setStatus('ready')} onError={() => setStatus('error')} />
      : <video controls playsInline preload="metadata" src={previewUrl} aria-label={file.name} onLoadedMetadata={() => setStatus('ready')} onError={() => setStatus('error')} />}
    {status === 'loading' && <div className="folio-public-loading"><Skeleton variant="preview" label="Loading preview…" /></div>}
  </div>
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
