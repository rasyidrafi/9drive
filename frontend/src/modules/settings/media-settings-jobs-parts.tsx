import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { SettingsJobCounts, SettingsJobRow } from './detail'
import {
  jobCountEntries,
  jobStatusLabel,
  type MediaJob,
  type MediaOverview,
} from './media'
import { TimeText } from './media-settings-parts'
import { mediaTaskLabel } from './media-settings-labels'

type Retry = ReturnType<typeof import('./media-settings-jobs').useRetryFailedJobs>

export function MediaJobRow({ job, retry }: { job: MediaJob; retry: Retry }) {
  const fileName = job.fileName || 'Untitled file'
  return <SettingsJobRow fileId={job.fileId} file={fileName} task={mediaTaskLabel(job.task)} status={jobStatusLabel(job.status)} tone={job.status}>
    <dl className="settings-media-job-meta">
      <div><dt>Attempt</dt><dd>{job.attempt}</dd></div>
      <div><dt>Worker</dt><dd>{job.workerId !== null && job.workerId !== '' ? <code className="settings-media-code">{job.workerId}</code> : '—'}</dd></div>
      <div><dt>Error</dt><dd>{job.errorCode !== null && job.errorCode !== '' ? <code className="settings-media-code">{job.errorCode}</code> : '—'}</dd></div>
      <div><dt>Updated</dt><dd><TimeText value={job.updatedAt} fallback="—" /></dd></div>
    </dl>
    {(job.status === 'failed' || job.status === 'completed') && <Button type="button" variant="outline" className="w-full max-w-[220px] justify-self-end"
      disabled={retry.busy || retry.readBlocked} loading={retry.pending === job.id} onClick={() => void retry.retryFailed(job.id)}>
      Regenerate thumbnail
    </Button>}
  </SettingsJobRow>
}

export function MediaJobsList({ data, retry }: { data: MediaOverview; retry: Retry }) {
  const countEntries = jobCountEntries(data.counts)
  return <>
    {countEntries.length > 0 && <SettingsJobCounts><dl className="settings-media-counts" aria-label="Media job counts">
      {countEntries.map((entry) => <div key={entry.status}>
        <dt className="storage-meta">{entry.label}</dt>
        <dd className="font-semibold tabular-nums">{entry.count.toLocaleString()}</dd>
      </div>)}
    </dl></SettingsJobCounts>}
    {data.jobs.length === 0
      ? <CompactEmptyState illustration="jobs" title="No thumbnail jobs yet" description="Thumbnail jobs will appear here as previews are generated." />
      : <ul aria-label="Recent media jobs">
        {data.jobs.map((job) => <MediaJobRow key={job.id} job={job} retry={retry} />)}
      </ul>}
  </>
}

export function MediaJobsRetry({ title, failedCount, busy, disabled, onRetry }: {
  title: string; failedCount: number; busy: boolean; disabled: boolean; onRetry: () => void
}) {
  if (failedCount === 0) return null
  return <div className="storage-row" aria-labelledby="media-retry-title">
    <div className="settings-media-heading">
      <h4 id="media-retry-title" className="font-semibold">{title}</h4>
      <p className="storage-meta">{failedCount} failed {failedCount === 1 ? 'job is' : 'jobs are'} ready to retry with the current routing policy.</p>
    </div>
    <Button type="button" variant="outline" disabled={disabled} loading={busy} onClick={onRetry}>
      Retry failed jobs
    </Button>
  </div>
}
