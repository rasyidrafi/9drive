import { Clock } from 'lucide-react'
import { formatBytes, formatDate } from '@/lib/api'
import { relativeExpiry, type CompressionReviewJob } from './compression-review-model'

type ReviewSummaryProps = { job: CompressionReviewJob; outputAvailable: boolean; savedLabel: string }

export function ReviewSummary({ job, outputAvailable, savedLabel }: ReviewSummaryProps) {
  return (
    <dl className="compression-review__summary">
      <div><dt>Original</dt><dd>{formatBytes(job.originalBytes)}</dd></div>
      <div><dt>Compressed</dt><dd>{outputAvailable ? formatBytes(job.outputBytes) : 'Unavailable'}</dd></div>
      <div><dt>Saved</dt><dd>{savedLabel}</dd></div>
    </dl>
  )
}

export function ReviewExpiry({ expiresAt }: { expiresAt: string | null }) {
  const relative = relativeExpiry(expiresAt)
  return (
    <div className="compression-review__expiry">
      <Clock size={16} aria-hidden="true" />
      {expiresAt !== null && relative ? (
        <p>
          Output expires <time dateTime={expiresAt}>{formatDate(expiresAt)}</time>
          {` (${relative})`}. After that, only the original is kept.
        </p>
      ) : (
        <p>No review expiration is set.</p>
      )}
    </div>
  )
}
