import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import type { CompressionJob } from './compression'
import { compressionJobLabel } from './compression-job-model'
import { CompressionJobRow } from './compression-job-presentation'
import { CompressionJobsLoading } from './compression-settings-loading'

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
  if (!jobs.length) {
    if (loading) return <CompressionJobsLoading />
    if (error) return null
    return (
      <CompactEmptyState
        illustration="jobs"
        title={filtered ? 'No matching jobs' : 'No compression jobs yet'}
        description={
          filtered ? 'Try another status or refresh.' : 'Compression jobs will appear here.'
        }
      />
    )
  }
  return (
    <ul aria-label="Compression jobs">
      {jobs.map((job) => (
        <CompressionJobRow key={job.id} job={job}>
          <CompressionJobActions job={job} actions={actions} />
        </CompressionJobRow>
      ))}
    </ul>
  )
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
        onClick={() => void retryJob(job)}
      >
        {retryingJob === job.id ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  )
}
