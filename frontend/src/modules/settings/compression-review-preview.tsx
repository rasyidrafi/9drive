import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { compressionMediaKind, compressionPreviewUrl, formatCompressionMime, reviewBytes, type CompressionReviewJob, type CompressionSide, type MediaKind } from './compression-review-model'
import { CompressionReviewPlayer, type Dimensions } from './compression-review-player'
import type { usePreviewComparison } from './compression-review-preview-state'

type Preview = ReturnType<typeof usePreviewComparison>
type ComparisonProps = { id: string; job: CompressionReviewJob; preview: Preview; outputAvailable: boolean; onReadyChange: (side: CompressionSide, ready: boolean) => void; onDimensions: (dimensions: Dimensions) => void }

export function PreviewComparison({ id, job, preview, outputAvailable, onReadyChange, onDimensions }: ComparisonProps) {
  return (
    <>
      {preview.error && (
        <div className="compression-review__preview-error" role="alert">
          <p>{preview.error}</p>
          <RetryPreview onClick={preview.retry} />
        </div>
      )}
      <div className="compression-review__grid" data-motion={/^(video\/|image\/gif)/i.test(job.mimeType)} key={preview.attempt}>
        <PreviewPane side="original" headingId={`${id}-original`} job={job} preview={preview} available onReadyChange={onReadyChange} onDimensions={onDimensions} />
        <PreviewPane side="output" headingId={`${id}-output`} job={job} preview={preview} available={outputAvailable} onReadyChange={onReadyChange} />
      </div>
    </>
  )
}

type PaneProps = { side: CompressionSide; headingId: string; job: CompressionReviewJob; preview: Preview; available: boolean; onReadyChange: (side: CompressionSide, ready: boolean) => void; onDimensions?: (dimensions: Dimensions) => void }

function validDimensions({ width, height }: Dimensions) {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
}

function isLoadingPreview(state: { failed: boolean; dimensions: Dimensions | null; error: string; kind: MediaKind | null }) {
  return !state.failed && !state.dimensions && !state.error && state.kind !== null
}

function PreviewPane({ side, headingId, job, preview, available, onReadyChange, onDimensions }: PaneProps) {
  const [failed, setFailed] = useState(false)
  const [dimensions, setDimensions] = useState<Dimensions | null>(null)
  const original = side === 'original'
  const title = original ? 'Original' : 'Compressed'
  const mime = original ? job.mimeType : job.outputMime
  const bytes = original ? job.originalBytes : job.outputBytes
  const kind = available ? compressionMediaKind(mime) : null
  const format = kind === null ? 'Unavailable' : formatCompressionMime(mime)
  const loading = isLoadingPreview({ failed, dimensions, error: preview.error, kind })

  function updateDimensions(value: Dimensions) {
    if (validDimensions(value)) {
      setDimensions(value)
      onDimensions?.(value)
      onReadyChange(side, true)
    }
  }

  return (
    <section className="compression-review__pane" aria-labelledby={headingId}>
      <div className="compression-review__stage" aria-busy={loading}>
        <PreviewStage available={available} kind={kind} preview={preview} failed={failed}
          source={{ job, title, side }} onDimensions={updateDimensions} onError={() => { setFailed(true); onReadyChange(side, false) }} />

      </div>
      <div className="compression-review__pane-head">
        <h3 id={headingId} className="compression-review__pane-title">{title}</h3>
        <span>{format} · {Boolean(bytes) ? reviewBytes(bytes) : 'Unavailable'}</span>
      </div>
    </section>
  )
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
  const mimeType = side === 'original' ? job.mimeType : job.outputMime
  return <ReviewMedia kind={kind} mimeType={mimeType ?? ''} name={job.name} title={title} url={url} onDimensions={onDimensions} onError={onError} />
}

type ReviewMediaProps = MediaEvents & { kind: MediaKind; mimeType: string; name: string; title: string; url: string }

function ReviewMedia({ kind, mimeType, name, title, url, onDimensions, onError }: ReviewMediaProps) {
  if (kind === 'video' || /^(image\/webp|image\/gif)(?:\s*;|$)/i.test(mimeType)) {
    return (
      <CompressionReviewPlayer url={url} mimeType={mimeType} title={`${title}: ${name}`}
        onDimensions={onDimensions} onError={onError} />
    )
  }
  return (
    <img src={url} alt={`${title}: ${name}`} decoding="async" draggable={false}
      onLoad={({ currentTarget }) => onDimensions({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
      onError={onError} />
  )
}
