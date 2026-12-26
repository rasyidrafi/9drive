import { useId } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Dialog } from '@/components/ui/dialog'
import { useReviewAction } from './compression-review-action-state'
import { ReviewActions } from './compression-review-actions'
import { ReviewExpiry, ReviewSummary } from './compression-review-facts'
import { describeSavings, type CompressionReviewProps } from './compression-review-model'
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

export function CompressionReview(props: CompressionReviewProps) {
  const { job, onClose } = props
  const action = useReviewAction(props)
  function requestClose() {
    if (action.busy === null) onClose()
  }
  return (
    <Dialog open busy={action.busy !== null} title="Review compressed copy" description={job.name} onClose={requestClose} className="compression-review-dialog">
      <ReviewContents key={job.id} job={job} action={action} onClose={requestClose} />
    </Dialog>
  )
}

type ReviewContentsProps = Pick<CompressionReviewProps, 'job' | 'onClose'> & {
  action: ReturnType<typeof useReviewAction>
}

function ReviewContents({ job, action, onClose }: ReviewContentsProps) {
  const id = useId()
  const outputAvailable = Boolean(job.outputMime) && Boolean(job.outputBytes)
  const savings = describeSavings({ job, outputAvailable })
  const preview = usePreviewComparison(job.id)
  return (
    <div className="compression-review" data-file-id={job.fileId} aria-busy={preview.loading || action.busy !== null || undefined}>
      <ReviewSummary job={job} outputAvailable={outputAvailable} savedLabel={savings.label} />
      <PreviewComparison id={id} job={job} preview={preview} outputAvailable={outputAvailable} />
      <ReviewExpiry expiresAt={job.expiresAt} />
      <div className="compression-review__warning" role="note">
        <AlertTriangle size={18} aria-hidden="true" />
        <p><strong>Replacing permanently deletes the original.</strong> Keep original discards the compressed copy and leaves your file unchanged.</p>
      </div>
      <ReviewActions id={id} blockedReason={savings.blockedReason} action={action} onClose={onClose} />
    </div>
  )
}
