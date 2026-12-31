import { Select } from '@/components/ui/select'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Lines, LoadingRegion } from '@/components/ui/skeleton'
import { formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { SettingsJobCounts, SettingsJobRow, SettingsRefresh } from '@/modules/settings/detail'
import {
  delayDescription, describeJob, faceDisclosure, jobModelText, jobStatusText, reprocessDescription,
  taskNames, workerErrorText, type AiProfile, type ImageJob, type ImageJobs, type JobAction,
} from './machine-learning'
import { animationNotice, videoNotice } from './settings-ml-notices'
import {
  jobActionLabel, jobCountFor, jobStatusLabel, jobStatuses, JOB_CLOCK_INTERVAL_MS,
  pendingConfirmDisabled, useJobActions, visibleJobActions, type AiJobStatusFilter, type PendingJobAction,
} from './settings-ml-jobs-state'
import type { Snapshot } from './settings-ml-snapshot'

type JobActionsState = ReturnType<typeof useJobActions>

function JobActionButtons({ job, videoEnabled, disabled, busy, onAction }: {
  job: ImageJob
  videoEnabled: boolean
  disabled: boolean
  busy: boolean
  onAction: (job: ImageJob, action: JobAction) => void
}) {
  const actions = visibleJobActions({ job, videoEnabled })
  if (actions.length === 0) return null
  return <div className="storage-actions">
    {actions.map(action => <Button key={action} type="button" size="sm" variant={action === 'deleteResult' ? 'danger' : 'outline'}
      aria-label={`${jobActionLabel(action)}: ${taskNames[job.task]} job`} disabled={disabled || busy}
      loading={busy} onClick={() => onAction(job, action)}>{jobActionLabel(action)}</Button>)}
  </div>
}

function JobCounts({ data }: { data: ImageJobs }) {
  return <SettingsJobCounts><dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" aria-label="AI job counts">
    {jobStatuses.map(status => <div key={status}>
      <dt className="storage-meta">{status === 'queued' ? 'Queued (includes delayed)' : jobStatusLabel(status)}</dt>
      <dd className="font-semibold tabular-nums">{jobCountFor(data.counts, status).toLocaleString()}</dd>
    </div>)}
  </dl></SettingsJobCounts>
}

function JobsList({ jobs, statusFilter, loading, failed, videoEnabled, now, busyId, onAction }: {
  jobs: ImageJob[]
  statusFilter: AiJobStatusFilter
  loading: boolean
  failed: boolean
  videoEnabled: boolean
  now: number
  busyId: string | null
  onAction: (job: ImageJob, action: JobAction) => void
}) {
  if (jobs.length === 0) return <CompactEmptyState illustration="jobs"
    title={statusFilter !== '' ? 'No recent jobs with this status' : 'No AI jobs yet'}
    description={statusFilter !== '' ? 'Try another status or refresh.' : 'Jobs appear here when you run a task or automatically process new uploads.'} />
  return <ul aria-label="Recent AI jobs">
    {jobs.map(job => <SettingsJobRow key={job.id} fileId={job.fileId} file={job.isVideo ? 'Video' : 'Image'} task={taskNames[job.task]}
      status={jobStatusText(job, now)} tone={job.status}
      note={delayDescription(job, now) ?? (job.status === 'failed' ? workerErrorText(job.errorCode) : undefined)}>
      <p className="storage-meta">{job.isVideo ? 'Video' : 'Image'} ID {job.fileId} · Updated <time dateTime={job.updatedAt}>{formatDate(job.updatedAt)}</time> · {jobModelText(job)} · Attempts: {job.attempt}</p>
      {job.resultId !== null && job.status !== 'completed' && <p className="storage-meta">Previous result is still published.</p>}
      <JobActionButtons job={job} videoEnabled={videoEnabled} disabled={loading || failed} busy={busyId === job.id} onAction={onAction} />
    </SettingsJobRow>)}
  </ul>
}

function jobDialogDescription(pending: PendingJobAction): string {
  if (pending.action === 'cancel') return 'A queued job will be cancelled and will not run.'
  if (pending.action === 'deleteResult') return 'The stored AI result will be deleted. The file itself is kept; reprocessing can create a new result.'
  return reprocessDescription(pending.job)
}

function ReprocessConsents({ actions, pending, busy }: { actions: JobActionsState; pending: PendingJobAction; busy: boolean }) {
  const { confirmConsent, faceConfirm } = actions
  const face = pending.job.task === 'face.analysis'
  const videoNote = pending.job.isVideo ? videoNotice : ''
  return <>
    <label className="storage-check items-start">
      <input type="checkbox" checked={confirmConsent} disabled={busy} onChange={event => actions.setConfirmConsent(event.target.checked)} />
      <span>I explicitly want to reprocess this job.</span>
    </label>
    {pending.job.resultId !== null && <label className="storage-check items-start">
      <input type="checkbox" checked={actions.confirmReplace} disabled={busy} onChange={event => actions.setConfirmReplace(event.target.checked)} />
      <span>I confirm replacement of the published result when the new run succeeds.{face && ' This can invalidate People decisions based on that result.'}</span>
    </label>}
    {face && <label className="storage-check items-start">
      <input type="checkbox" checked={faceConfirm} disabled={busy || !confirmConsent} onChange={event => actions.setFaceConfirm(event.target.checked)} />
      <span>I consent to face analysis for this reprocessing. {videoNote} {faceDisclosure}</span>
    </label>}
  </>
}

function RetryFaceConsent({ actions, pending, busy }: { actions: JobActionsState; pending: PendingJobAction; busy: boolean }) {
  const videoNote = pending.job.isVideo ? videoNotice : ''
  return <label className="storage-check items-start">
    <input type="checkbox" checked={actions.faceConfirm} disabled={busy} onChange={event => actions.setFaceConfirm(event.target.checked)} />
    <span>I allow face analysis on this {pending.job.isVideo ? 'video' : 'private image preview'} again. {videoNote} {faceDisclosure}</span>
  </label>
}

function JobConsentFields({ actions, pending, busy }: { actions: JobActionsState; pending: PendingJobAction; busy: boolean }) {
  const reprocess = pending.action === 'reprocess'
  const retry = pending.action === 'retry'
  const showNotice = !pending.job.isVideo && (retry || reprocess)
  const retryFace = retry && pending.job.task === 'face.analysis'
  return <>
    {showNotice && <p className="storage-meta">{animationNotice}</p>}
    {reprocess && <ReprocessConsents actions={actions} pending={pending} busy={busy} />}
    {retryFace && <RetryFaceConsent actions={actions} pending={pending} busy={busy} />}
  </>
}

function JobActionDialog({ actions }: { actions: JobActionsState }) {
  const { pending, busyId, confirmConsent, faceConfirm, confirmReplace } = actions
  if (pending === null) return null
  const busy = busyId !== null
  const confirmDisabled = busy || pendingConfirmDisabled({ pending, confirmConsent, faceConfirm, confirmReplace })
  return <Dialog open busy={busy} title={`${jobActionLabel(pending.action)}?`} className="storage-dialog" onClose={actions.closeAction} description={jobDialogDescription(pending)}>
    <div className="storage-stack">
      <p className="storage-inset font-semibold [overflow-wrap:anywhere]">{describeJob(pending.job)} · File {pending.job.fileId}</p>
      <JobConsentFields actions={actions} pending={pending} busy={busy} />
      <StorageNotice feedback={actions.feedback} />
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={busy} onClick={actions.closeAction}>Cancel</Button>
        <Button type="button" variant={pending.action === 'deleteResult' ? 'danger' : 'default'} loading={busy} disabled={confirmDisabled} onClick={() => void actions.runPending()}>{jobActionLabel(pending.action)}</Button>
      </div>
    </div>
  </Dialog>
}

function ProfileFilter({ profiles, value, change }: { profiles: readonly AiProfile[]; value: string; change: (id: string) => void }) {
  return <label className="storage-field"><span className="sr-only">Profile</span>
    <Select variant="sm" value={value} onChange={event => change(event.target.value)}>
      <option value="">All profiles</option>
      {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label} · {profile.modelRevision}</option>)}
    </Select>
  </label>
}

export function ImageJobsPanel({ snapshot, videoEnabled, profiles }: { snapshot: Snapshot<ImageJobs>; videoEnabled: boolean; profiles: readonly AiProfile[] }) {
  const { data, loading, failed, reload } = snapshot
  const [statusFilter, setStatusFilter] = useState<AiJobStatusFilter>('')
  const [profileFilter, setProfileFilter] = useState('')
  const [now, setNow] = useState(Date.now)
  const actions = useJobActions({ reload, videoEnabled })
  useEffect(() => {
    if (data === null || !data.jobs.some(job => job.delay)) return
    const timer = window.setInterval(() => setNow(Date.now()), JOB_CLOCK_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [data])
  const jobs = (data?.jobs ?? []).filter(job => (statusFilter === '' || job.status === statusFilter) && (profileFilter === '' || job.profileId === profileFilter))
  return <div className="storage-stack">
    <SettingsRefresh scope="jobs-ai" disabled={loading} busy={loading} onClick={reload} />
    <SettingsSectionHeader title="Recent jobs" wrap>
      <div className="flex min-w-0 flex-wrap gap-2">
      {profiles.length > 0 && <ProfileFilter profiles={profiles} value={profileFilter} change={setProfileFilter} />}
      <label className="storage-field"><span className="sr-only">Status</span>
        <Select variant="sm" width="fit" value={statusFilter} disabled={loading} onChange={event => setStatusFilter(event.target.value as AiJobStatusFilter)}>
          <option value="">All statuses</option>
          {jobStatuses.map(status => <option key={status} value={status}>{jobStatusLabel(status)}</option>)}
        </Select>
      </label>
      </div>
    </SettingsSectionHeader>
    {loading && data === null && <LoadingRegion className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" label="Loading AI jobs…">
      {jobStatuses.map(status => <Lines key={status} />)}
    </LoadingRegion>}
    {failed && <StorageNotice feedback={{ text: data !== null ? 'Could not refresh AI jobs. Showing the last results.' : 'Could not load AI jobs.', error: true }} />}
    {actions.toast}
    {data !== null && <div className="storage-stack" aria-busy={loading}>
      {data.jobs.length > 0 && <JobCounts data={data} />}
      <JobsList jobs={jobs} statusFilter={statusFilter} loading={loading} failed={failed} videoEnabled={videoEnabled} now={now} busyId={actions.busyId} onAction={actions.openAction} />
    </div>}
    <JobActionDialog actions={actions} />
  </div>
}
