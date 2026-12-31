import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import type { CompressionJob } from './compression'
import { compressionJobLabel } from './compression-job-model'
import { CompressionJobRow } from './compression-job-presentation'
import { SettingsJobList } from './settings-job-list'

type JobActions = {
  disabled: boolean
  retryingJob: string | null
  retryJob: (job: CompressionJob) => Promise<void>
  openReview?: (job: CompressionJob) => void
}

export function CompressionJobsList({
  jobs,
  loading,
  error,
  filtered,
  actions,
}: {
  jobs: CompressionJob[]
  loading: boolean
  error: string
  filtered: boolean
  actions: JobActions
}) {
  const items = jobs.length === 0 && (loading || error !== '') ? null : jobs
  return <SettingsJobList items={items} pending={loading} label="Compression jobs" loadingLabel="Loading compression jobs…"
    renderRow={job => <CompressionJobRow key={job.id} job={job}>
      <CompressionJobActions job={job} actions={actions} />
    </CompressionJobRow>}
    empty={<CompactEmptyState illustration="jobs"
      title={filtered ? 'No matching jobs' : 'No compression jobs yet'}
      description={filtered ? 'Try another filter or refresh.' : 'Compression jobs will appear here.'} />} />
}

function CompressionJobActions({ job, actions }: { job: CompressionJob; actions: JobActions }) {
  const { disabled, retryingJob, retryJob, openReview } = actions
  const label = compressionJobLabel(job)
  if (job.status === 'review' && openReview) {
    return (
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
    )
  }
  if (job.status !== 'failed') return null
  return (
    <div className={openReview ? undefined : 'storage-actions settings-compression-job-actions'}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={`Retry ${label}`}
        disabled={disabled || Boolean(retryingJob)}
        loading={retryingJob === job.id}
        onClick={() => void retryJob(job)}
      >
        Retry
      </Button>
    </div>
  )
}
