import { Clock } from 'lucide-react'
import { formatDate } from '@/lib/api'
import { relativeExpiry } from './compression-review-model'

export function ReviewExpiry({ expiresAt }: { expiresAt: string | null }) {
  const relative = relativeExpiry(expiresAt)
  return (
    <div className="compression-review__expiry">
      <Clock size={14} aria-hidden="true" />
      {expiresAt !== null && relative ? (
        <time dateTime={expiresAt} title={formatDate(expiresAt)}>{relative === 'expired' ? 'Expired' : `${relative.replace(/^in /, '')} left`}</time>
      ) : (
        <p>No review expiration is set.</p>
      )}
    </div>
  )
}
