import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { formatBytes } from '@/lib/api'
import { type CompressionJob, compressionSavings } from './compression'
import type { useCompressionBulk } from './compression-history-bulk'
import { compressionJobLabel } from './compression-job-model'
import { CompressionJobTime } from './compression-job-presentation'
import { CompressionJobsLoading } from './compression-settings-loading'
import { SettingsFileThumbnail } from './detail'

type QueueProps = {
  jobs: CompressionJob[]
  bulk: ReturnType<typeof useCompressionBulk>
  readBlocked: boolean
  openReview: (job: CompressionJob) => void
}

export function CompressionReviewQueue({
  jobs,
  bulk,
  readBlocked,
  openReview,
  loading,
  error,
  clearFeedback,
}: QueueProps & {
  loading: boolean
  error: string
  clearFeedback: () => void
}) {
  if (!jobs.length) return <EmptyReviewQueue loading={loading} error={error} />
  const blocked = Boolean(bulk.bulkAction)
  return (
    <>
      {bulk.visibleReviewIds.length > 0 && (
        <CompressionBulkControls
          bulk={bulk}
          disabled={readBlocked || blocked}
          clearFeedback={clearFeedback}
        />
      )}
      <div aria-label="Copies awaiting review">
        {jobs
          .filter((job) => job.status === 'review')
          .map((job) => (
            <CompressionReviewRow
              key={job.id}
              job={job}
              bulk={bulk}
              readBlocked={readBlocked}
              openReview={openReview}
            />
          ))}
      </div>
      {bulk.visibleReviewIds.length > 0 && (
        <p className="storage-meta">
          Unapproved copies expire after seven days. Originals stay unchanged.
        </p>
      )}
    </>
  )
}

function CompressionBulkControls({
  bulk,
  disabled,
  clearFeedback,
}: {
  bulk: QueueProps['bulk']
  disabled: boolean
  clearFeedback: () => void
}) {
  const {
    selectAllRef,
    allReviewSelected,
    toggleAllReview,
    bulkAction,
    selection,
    visibleReviewIds,
  } = bulk
  return (
    <div className="settings-review-head" role="group" aria-label="Bulk review actions">
      <label>
        <input
          ref={selectAllRef}
          type="checkbox"
          checked={allReviewSelected}
          onChange={toggleAllReview}
          disabled={Boolean(bulkAction)}
        />
        Select all review jobs
      </label>
      {selection.size ? (
        <CompressionBulkButtons bulk={bulk} disabled={disabled} clearFeedback={clearFeedback} />
      ) : (
        <span>{visibleReviewIds.length.toLocaleString()} awaiting review on this page</span>
      )}
    </div>
  )
}

function CompressionReviewRow({
  job,
  bulk,
  readBlocked,
  openReview,
}: Omit<QueueProps, 'jobs'> & { job: CompressionJob }) {
  const label = compressionJobLabel(job)
  const selected = bulk.selection.has(job.id)
  const disabled = readBlocked || Boolean(bulk.bulkAction)
  return (
    <div className="settings-review-row" data-selected={selected}>
      <input
        type="checkbox"
        aria-label={`Select ${label}`}
        checked={selected}
        disabled={Boolean(bulk.bulkAction)}
        onChange={(event) => bulk.toggleReviewJob(job.id, event.target.checked)}
      />
      <button
        type="button"
        className="settings-review-file"
        disabled={disabled}
        onClick={() => openReview(job)}
      >
        <SettingsFileThumbnail fileId={job.fileId} />
        <span>
          {label}
          <small>
            Expires <CompressionJobTime value={job.expiresAt} fallback="—" />
          </small>
        </span>
      </button>
      <CompressionReviewSizes job={job} />
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={`Review ${label}`}
        disabled={disabled}
        onClick={() => openReview(job)}
      >
        Review
      </Button>
    </div>
  )
}

function EmptyReviewQueue({ loading, error }: { loading: boolean; error: string }) {
  if (loading) return <CompressionJobsLoading />
  if (error) return null
  return (
    <CompactEmptyState
      illustration="jobs"
      title="Nothing to review"
      description="Compressed copies awaiting approval appear here for seven days."
    />
  )
}

function CompressionBulkButtons({
  bulk,
  disabled,
  clearFeedback,
}: {
  bulk: QueueProps['bulk']
  disabled: boolean
  clearFeedback: () => void
}) {
  const { selection, runBulk, bulkAction, setBulkConfirm } = bulk
  return (
    <div className="storage-actions">
      <span>{selection.size} selected</span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() => void runBulk('discard')}
      >
        {bulkAction === 'discard' ? 'Keeping originals…' : 'Keep original selected'}
      </Button>
      <Button
        type="button"
        size="sm"
        disabled={disabled}
        onClick={() => {
          clearFeedback()
          setBulkConfirm(true)
        }}
      >
        {bulkAction === 'replace' ? 'Replacing…' : 'Replace selected'}
      </Button>
    </div>
  )
}

const ZERO_BYTES = 0n

function CompressionReviewSizes({ job }: { job: CompressionJob }) {
  const savings = compressionSavings(job.originalBytes, job.outputBytes)
  return (
    <span className="settings-review-sizes">
      {formatBytes(job.originalBytes)} →{' '}
      {job.outputBytes !== null && job.outputBytes !== '' ? formatBytes(job.outputBytes) : '—'}
      <small>
        {savings && savings.bytes > ZERO_BYTES
          ? `Save ${formatBytes(savings.bytes)} (${savings.percent})`
          : 'No savings recorded'}
      </small>
    </span>
  )
}
