import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import type { CompressionJob } from './compression'
import type { useCompressionBulk } from './compression-history-bulk'
import { compressionJobLabel } from './compression-job-model'
import { compressionSavings, relativeExpiry, reviewBytes } from './compression-review-model'
import { SettingsJobList } from './settings-job-list'
import { SettingsFileThumbnail, SettingsJobFile, SettingsJobSummary } from './settings-job-row'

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
  const items = jobs.filter(job => job.status === 'review')
  const blocked = readBlocked || Boolean(bulk.bulkAction)
  return <SettingsJobList items={items.length === 0 && (loading || error !== '') ? null : items} pending={loading}
    label="Copies awaiting review" loadingLabel="Loading copies awaiting review…" layout="review"
    header={<CompressionBulkControls bulk={bulk} disabled={blocked} clearFeedback={clearFeedback} />}
    renderRow={job => <CompressionReviewRow key={job.id} job={job} bulk={bulk} readBlocked={readBlocked} openReview={openReview} />}
    empty={<CompactEmptyState illustration="jobs" title="Nothing to review"
      description="Compressed copies awaiting approval appear here for seven days." />} />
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
        Select all
      </label>
      {selection.size > 0 && (
        <CompressionBulkButtons bulk={bulk} disabled={disabled} clearFeedback={clearFeedback} />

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
  return <li className="settings-job-row" data-selected={selected}>
    <SettingsJobSummary
      selection={<input type="checkbox" aria-label={`Select ${label}`} checked={selected} disabled={Boolean(bulk.bulkAction)}
        onChange={event => bulk.toggleReviewJob(job.id, event.target.checked)} />}
      file={<button type="button" className="settings-review-file" disabled={disabled} onClick={() => openReview(job)}>
        <SettingsJobFile thumbnail={<SettingsFileThumbnail fileId={job.fileId} />}
          note={<CompressionReviewFileNote job={job} />}>
          {label}
        </SettingsJobFile>
      </button>}
      status={<CompressionReviewSizes job={job} />}
      action={<Button type="button" size="sm" variant="outline" aria-label={`Review ${label}`}
        disabled={disabled} onClick={() => openReview(job)}>Review</Button>}
    />
  </li>
}

function CompressionReviewFileNote({ job }: { job: CompressionJob }) {
  const output = job.outputBytes !== null && job.outputBytes !== '' ? reviewBytes(job.outputBytes) : '—'
  return <>
    {job.partialFrames != null && <>Incomplete output · {job.partialFrames} verified frames<br /></>}
    {reviewBytes(job.originalBytes)} → {output}
  </>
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
        loading={bulkAction === 'discard'}
        onClick={() => void runBulk('discard')}
      >
        Keep original selected
      </Button>
      <Button
        type="button"
        size="sm"
        disabled={disabled}
        loading={bulkAction === 'replace'}
        onClick={() => {
          clearFeedback()
          setBulkConfirm(true)
        }}
      >
        Replace selected
      </Button>
    </div>
  )
}

const ZERO_BYTES = 0n

function CompressionReviewSizes({ job }: { job: CompressionJob }) {
  const savings = compressionSavings({ originalBytes: job.originalBytes, outputBytes: job.outputBytes })
  const expiry = relativeExpiry(job.expiresAt)
  return (
    <span className="settings-review-sizes">
      {savings && savings.savedBytes > ZERO_BYTES ? `Save ${Math.round(savings.percent)}%` : 'Original kept · no savings recorded'}
      {expiry && <small title={job.expiresAt ?? undefined}>
        {expiry.startsWith('in ') ? `${expiry.replace(/^in /, '')} left` : expiry}
      </small>}
    </span>
  )
}
