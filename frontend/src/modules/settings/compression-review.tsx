import { useId, useState } from 'react'
import { Dialog } from '@/components/ui/dialog'
import { useReviewAction } from './compression-review-action-state'
import { ReviewActions } from './compression-review-actions'
import { ReviewExpiry } from './compression-review-facts'
import { describeSavings, type CompressionReviewProps } from './compression-review-model'
import type { Dimensions } from './compression-review-player'
import { PreviewComparison } from './compression-review-preview'
import { usePreviewComparison } from './compression-review-preview-state'
import './compression-review.css'

export {
  compressionMediaKind,
  compressionPreviewUrl,
  compressionSavings,
  formatCompressionMime,
  relativeExpiry,
} from './compression-review-model'
export type { CompressionReviewJob, CompressionReviewProps, CompressionSavings } from './compression-review-model'

const SECONDS_PER_MINUTE = 60

function describeDimensions({ width, height, durationSeconds }: Dimensions) {
  const size = ` · ${width} × ${height} px`
  if (durationSeconds === undefined || durationSeconds <= 0 || !Number.isFinite(durationSeconds)) return size
  const seconds = Math.round(durationSeconds)
  return `${size} · ${Math.floor(seconds / SECONDS_PER_MINUTE)}:${String(seconds % SECONDS_PER_MINUTE).padStart(2, '0')}`
}

export function CompressionReview(props: CompressionReviewProps) {
  const { job, onClose } = props
  const [dimensions, setDimensions] = useState<(Dimensions & { jobId: string }) | null>(null)
  const action = useReviewAction(props)
  function requestClose() {
    if (action.busy === null) onClose()
  }
  return (
    <Dialog open busy={action.busy !== null} title="Review compressed copy" description={`${job.name}${job.mimeType.startsWith('video/') ? ' · First 5 seconds' : dimensions?.jobId === job.id ? describeDimensions(dimensions) : ''}`} onClose={requestClose} className="compression-review-dialog">
      <ReviewContents key={job.id} job={job} action={action} onDimensions={(value) => setDimensions({ jobId: job.id, ...value })} />
    </Dialog>
  )
}

type ReviewContentsProps = Pick<CompressionReviewProps, 'job'> & {
  action: ReturnType<typeof useReviewAction>
  onDimensions: (dimensions: Dimensions) => void
}

function previewsReady(readiness: { attempt: number; original: boolean; originalUnavailable: boolean; output: boolean },
  preview: ReturnType<typeof usePreviewComparison>) {
  return readiness.attempt === preview.attempt && (readiness.original || readiness.originalUnavailable) && readiness.output && !preview.error
}

function ReviewContents({ job, action, onDimensions }: ReviewContentsProps) {
  const id = useId()
  const outputAvailable = Boolean(job.outputMime) && Boolean(job.outputBytes)
  const savings = describeSavings({ job, outputAvailable })
  const preview = usePreviewComparison(job.id)
  const [readiness, setReadiness] = useState({ attempt: -1, original: false, originalUnavailable: false, output: false })
  const ready = previewsReady(readiness, preview)
  function setSideReady(side: 'original' | 'output', value: boolean) {
    setReadiness((previous) => {
      if (previous.attempt === preview.attempt && (side === 'original' ? previous.original === value && previous.originalUnavailable === !value : previous.output === value)) return previous
      return {
        ...(previous.attempt === preview.attempt ? previous : { attempt: preview.attempt, original: false, originalUnavailable: false, output: false }),
        [side]: value,
        ...(side === 'original' ? { originalUnavailable: !value } : {}),
      }
    })
  }
  return (
    <div className="compression-review" data-file-id={job.fileId} aria-busy={preview.loading || action.busy !== null || undefined}>
      <PreviewComparison id={id} job={job} preview={preview} outputAvailable={outputAvailable} onReadyChange={setSideReady} onDimensions={onDimensions} />
      {readiness.attempt === preview.attempt && readiness.originalUnavailable && <p role="status">Original preview unavailable. Review the compressed output before choosing Replace.</p>}
      {job.partialFrames != null && <p role="status">Incomplete output: {job.partialFrames} verified frames. The remaining frames are missing; the original is retained.</p>}
      <div className="compression-review__meta">
        <strong>{savings.label.includes('%') ? `Save ${savings.label}` : savings.label}</strong>
        <ReviewExpiry expiresAt={job.expiresAt} />
      </div>
      <ReviewActions id={id} blockedReason={savings.blockedReason} previewsReady={ready} action={action} />
    </div>
  )
}
