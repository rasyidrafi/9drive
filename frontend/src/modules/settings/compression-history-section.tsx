import { StorageNotice } from '@/modules/storage/storage-ui'
import type { CompressionJob, CompressionOverview } from './compression'
import type { useCompressionBulk } from './compression-history-bulk'
import { CompressionReviewQueue } from './compression-history-queue'
import { CompressionJobStatusFilter } from './compression-job-presentation'
import { CompressionJobsList } from './compression-jobs-list'
import type { useCompressionRetry } from './compression-jobs-retry'
import { CompressionPagination } from './compression-settings-loading'
import type {
  CompressionStatusFilter,
  useCompressionOverview,
} from './compression-settings-overview'

type HistoryProps = {
  data: CompressionOverview
  review: boolean
  status: CompressionStatusFilter
  changeStatus: (status: CompressionStatusFilter) => void
  bulk: ReturnType<typeof useCompressionBulk>
  overview: ReturnType<typeof useCompressionOverview>
  retry: ReturnType<typeof useCompressionRetry>
  openReview: (job: CompressionJob) => void
}

export function CompressionHistorySection({
  data,
  review,
  status,
  changeStatus,
  bulk,
  overview,
  retry,
  openReview,
}: HistoryProps) {
  const { loading, error, readBlocked } = overview
  const bulkBusy = Boolean(bulk.bulkAction)
  return (
    <section className="storage-stack compression-owner-history" aria-labelledby="compression-jobs-title">
      <CompressionHistoryHeader
        review={review}
        populated={data.jobs.length > 0}
        status={status}
        bulkBusy={bulkBusy}
        changeStatus={changeStatus}
      />
      <StorageNotice feedback={retry.jobFeedback} />
      {review ? (
        <CompressionReviewQueue
          jobs={data.jobs}
          bulk={bulk}
          readBlocked={readBlocked}
          openReview={openReview}
          loading={loading}
          error={error}
          clearFeedback={() => retry.setJobFeedback(null)}
        />
      ) : (
        <CompressionJobsList
          jobs={data.jobs}
          loading={loading}
          error={error}
          filtered={Boolean(status)}
          actions={{ ...retry, openReview, disabled: readBlocked || bulkBusy }}
        />
      )}
      <CompressionPagination
        {...overview}
        cursor={data.nextCursor}
        disabled={loading || bulkBusy}
      />
    </section>
  )
}

function CompressionHistoryHeader({
  review,
  populated,
  status,
  bulkBusy,
  changeStatus,
}: {
  review: boolean
  populated: boolean
  status: CompressionStatusFilter
  bulkBusy: boolean
  changeStatus: (status: CompressionStatusFilter) => void
}) {
  return review ? (
    <h4 id="compression-jobs-title" className={populated ? 'font-semibold' : 'sr-only'}>Ready for review</h4>
  ) : (
    <div className="storage-row">
      <h4 id="compression-jobs-title" className="font-semibold">History</h4>
      <CompressionJobStatusFilter value={status} disabled={bulkBusy} onChange={changeStatus} />
    </div>
  )
}
