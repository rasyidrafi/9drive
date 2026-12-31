import { useEffect } from 'react'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { NumberedPager } from '@/modules/files/numbered-pagination'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { compressionPageSize, type CompressionJob, type CompressionOverview } from './compression'
import type { useCompressionBulk } from './compression-history-bulk'
import { CompressionReviewQueue } from './compression-history-queue'
import { CompressionJobStatusFilter, CompressionJobTypeFilter } from './compression-job-presentation'
import { CompressionJobsList } from './compression-jobs-list'
import type { useCompressionRetry } from './compression-jobs-retry'
import type {
  CompressionStatusFilter,
  CompressionTaskFilter,
  useCompressionOverview,
} from './compression-settings-overview'

type HistoryProps = {
  data: CompressionOverview
  review: boolean
  page: number
  onPageChange: (page: number) => void
  status: CompressionStatusFilter
  changeStatus: (status: CompressionStatusFilter) => void
  task: CompressionTaskFilter
  changeTask: (task: CompressionTaskFilter) => void
  bulk: ReturnType<typeof useCompressionBulk>
  overview: ReturnType<typeof useCompressionOverview>
  retry: ReturnType<typeof useCompressionRetry>
  openReview: (job: CompressionJob) => void
}

export function CompressionHistorySection({
  data,
  review,
  page,
  onPageChange,
  status,
  changeStatus,
  task,
  changeTask,
  bulk,
  overview,
  retry,
  openReview,
}: HistoryProps) {
  const { loading, error, readBlocked } = overview
  const bulkBusy = Boolean(bulk.bulkAction)
  // WHY: The server clamps out-of-range pages; keep the requested page in sync with it once the read settles.
  useEffect(() => {
    if (!loading && data.page !== undefined && data.page !== page) onPageChange(data.page)
  }, [loading, data.page, page, onPageChange])
  function goToPage(target: number) {
    if (loading || bulkBusy) return
    onPageChange(target)
    document.getElementById('compression-jobs-title')?.focus()
  }
  return (
    <section className="storage-stack compression-owner-history" aria-labelledby="compression-jobs-title">
      <SettingsSectionHeader id="compression-jobs-title" tabIndex={-1} title={review ? 'Ready for review' : 'Compression activity'}>
        {!review && <div className="settings-compression-history-filters">
          <CompressionJobTypeFilter value={task} disabled={bulkBusy} onChange={changeTask} />
          <CompressionJobStatusFilter value={status} disabled={bulkBusy} onChange={changeStatus} />
        </div>}
      </SettingsSectionHeader>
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
          filtered={Boolean(status || task)}
          actions={{ ...retry, openReview, disabled: readBlocked || bulkBusy }}
        />
      )}
      <NumberedPager
        page={page}
        total={data.total ?? data.jobs.length}
        pending={loading}
        disabled={bulkBusy}
        label={review ? 'Compression review pages' : 'Compression history pages'}
        pageSize={compressionPageSize}
        onNavigatePage={goToPage}
      />
    </section>
  )
}
