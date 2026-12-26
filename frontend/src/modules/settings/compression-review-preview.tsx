import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { formatBytes } from '@/lib/api'
import { compressionMediaKind, compressionPreviewUrl, formatCompressionMime, type CompressionReviewJob, type CompressionSide, type MediaKind } from './compression-review-model'
import type { usePreviewComparison } from './compression-review-preview-state'

type Preview = ReturnType<typeof usePreviewComparison>
type ComparisonProps = { id: string; job: CompressionReviewJob; preview: Preview; outputAvailable: boolean }

export function PreviewComparison({ id, job, preview, outputAvailable }: ComparisonProps) {
  return (
    <>
      {preview.error && (
        <div className="compression-review__preview-error" role="alert">
          <p>{preview.error}</p>
          <RetryPreview onClick={preview.retry} />
        </div>
      )}
      <div className="compression-review__grid" key={preview.attempt}>
        <PreviewPane side="original" headingId={`${id}-original`} job={job} preview={preview} available />
        <PreviewPane side="output" headingId={`${id}-output`} job={job} preview={preview} available={outputAvailable} />
      </div>
    </>
  )
}

type PaneProps = { side: CompressionSide; headingId: string; job: CompressionReviewJob; preview: Preview; available: boolean }
type Dimensions = { width: number; height: number }

function PreviewPane({ side, headingId, job, preview, available }: PaneProps) {
  const [failed, setFailed] = useState(false)
  const [dimensions, setDimensions] = useState<Dimensions | null>(null)
  const original = side === 'original'
  const title = original ? 'Original' : 'Compressed'
  const mime = original ? job.mimeType : job.outputMime
  const bytes = original ? job.originalBytes : job.outputBytes
  const kind = available ? compressionMediaKind(mime) : null
  const format = available && Boolean(mime) ? formatCompressionMime(mime) : 'Unavailable'

  function updateDimensions({ width, height }: Dimensions) {
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) setDimensions({ width, height })
  }

  return (
    <section className="compression-review__pane" aria-labelledby={headingId}>
      <header className="compression-review__pane-head">
        <h3 id={headingId} className="compression-review__pane-title">{title}</h3>
        <span className="compression-review__badge">{format}</span>
      </header>
      <div className="compression-review__stage" aria-busy={preview.loading || undefined}>
        <PreviewStage available={available} kind={kind} preview={preview} failed={failed}
          source={{ job, title, side }} onDimensions={updateDimensions} onError={() => setFailed(true)} />
      </div>
      <dl className="compression-review__facts">
        <div><dt>Format</dt><dd>{format}</dd></div>
        <div><dt>Dimensions</dt><dd><DimensionsLabel dimensions={dimensions} unavailable={kind === null || preview.error !== ''} failed={failed} /></dd></div>
        <div><dt>Size</dt><dd>{Boolean(bytes) ? formatBytes(bytes) : 'Unavailable'}</dd></div>
      </dl>
    </section>
  )
}

function DimensionsLabel({ dimensions, unavailable, failed }: { dimensions: Dimensions | null; unavailable: boolean; failed: boolean }) {
  if (unavailable) return 'Unavailable'
  if (dimensions !== null) return `${dimensions.width} × ${dimensions.height}`
  if (failed) return 'Unavailable'
  return <Skeleton variant="inline" label="Loading dimensions…" />
}

function RetryPreview({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" size="sm" variant="outline" onClick={onClick}>
      <RefreshCw size={14} aria-hidden="true" />Retry preview
    </Button>
  )
}

type MediaEvents = { onDimensions: (dimensions: Dimensions) => void; onError: () => void }
type StageProps = MediaEvents & {
  available: boolean
  failed: boolean
  kind: MediaKind | null
  preview: Preview
  source: { job: CompressionReviewJob; title: string; side: CompressionSide }
}

function PreviewStage({ available, kind, preview, failed, source, onDimensions, onError }: StageProps) {
  if (!available) return <p className="compression-review__stage-state">Compressed output is unavailable.</p>
  if (kind === null) return <p className="compression-review__stage-state">Preview is not available for this file type.</p>
  if (preview.error) return <p className="compression-review__stage-state">Preview unavailable.</p>
  if (!preview.token) return <Skeleton variant="preview" label="Loading preview…" />
  if (failed) {
    return (
      <div className="compression-review__stage-state">
        <p>Preview could not be loaded.</p>
        <RetryPreview onClick={preview.retry} />
      </div>
    )
  }
  const { job, side, title } = source
  const url = compressionPreviewUrl(job.id, { side, token: preview.token })
  return <ReviewMedia kind={kind} name={job.name} title={title} url={url} onDimensions={onDimensions} onError={onError} />
}

type ReviewMediaProps = MediaEvents & { kind: MediaKind; name: string; title: string; url: string }

function ReviewMedia({ kind, name, title, url, onDimensions, onError }: ReviewMediaProps) {
  if (kind === 'video') {
    return (
      <video src={url} controls preload="metadata" playsInline aria-label={`${title} video: ${name}`}
        onLoadedMetadata={({ currentTarget }) => onDimensions({ width: currentTarget.videoWidth, height: currentTarget.videoHeight })}
        onError={onError} />
    )
  }
  return (
    <img src={url} alt={`${title}: ${name}`} decoding="async" draggable={false}
      onLoad={({ currentTarget }) => onDimensions({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
      onError={onError} />
  )
}
