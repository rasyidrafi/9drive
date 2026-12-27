import { formatDate } from '@/lib/api'
import type { Status } from './api'

function groupingDescription(status: Status) {
  if (!status.indexing) return 'Enable biometric face indexing above to group faces.'
  if (status.enabled) return 'Grouping is on. Turning it off keeps your People data.'
  return 'Group similar faces privately, without identifying people by name.'
}

export function GroupingSummary({ status, isCurrent }: { status: Status; isCurrent: boolean }) {
  return (
    <div className="storage-meta" role="status">
      <p>
        {!isCurrent && 'Last known: '}
        {groupingDescription(status)}
      </p>
      {!status.healthy && <p>The grouping service is temporarily unavailable.</p>}
      {status.enabled && status.indexing && !status.workerAvailable && (
        <p>No compatible face analysis worker is available. Saved albums are still readable while People and indexing consent are enabled.</p>
      )}
    </div>
  )
}

export function GroupingProgress({ status }: { status: Status }) {
  const counts = {
    'Pending grouping': status.pending,
    'Pending indexing': status.pendingIndex,
    Failed: status.failed,
    Processed: status.processed,
    'To review': status.review,
  }
  return (
    <details className="storage-meta">
      <summary>Grouping progress{status.failed > 0 && ` · ${status.failed} failed`}</summary>
      <p>
        Last sync:{' '}
        {status.lastSyncAt !== null && status.lastSyncAt !== '' ? (
          <time dateTime={status.lastSyncAt}>{formatDate(status.lastSyncAt)}</time>
        ) : (
          'Not yet recorded'
        )}
      </p>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="People progress">
        {Object.entries(counts).map(([label, count]) => (
          <div key={label}>
            <dt className="storage-meta">{label}</dt>
            <dd className="font-semibold tabular-nums">{count.toLocaleString()}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}
