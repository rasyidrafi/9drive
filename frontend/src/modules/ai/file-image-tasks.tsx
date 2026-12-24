import { useCallback, useEffect, useRef, useState } from 'react'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { ScanFace } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { apiFetch, formatDate } from '@/lib/api'
import { getStoredUser } from '@/lib/auth'
import { StorageNotice, type Feedback } from '@/pages/storage-settings-ui'
import {
  createMachineLearningApi, faceDisclosure, jobActions, jobStatusLabels, mergeFileTasks, taskNames, workerErrorText,
  type ImageJob, type JobStatus, type Task,
} from './machine-learning'

const api = createMachineLearningApi(apiFetch)
const jobActionLabels = { retry: 'Retry', cancel: 'Cancel', reprocess: 'Reprocess', deleteResult: 'Delete result' } as const
type JobActionKey = keyof typeof jobActionLabels
type ConfirmState = { job: ImageJob; action: JobActionKey } | null

export function isImageFile(file: { mimeType?: string | null; kind?: string | null } | null | undefined): boolean {
  if (getStoredUser()?.role !== 'admin') return false
  const mime = file?.mimeType?.toLowerCase() ?? ''
  if (mime.startsWith('image/')) return true
  return file?.kind === 'image'
}

function loadTasks(signal: AbortSignal, fileId: string) {
  return api.fileTasks(fileId, signal)
}

export function FileImageTasks({ fileId }: { fileId: string }) {
  const [tasks, setTasks] = useState<ReturnType<typeof mergeFileTasks> | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [confirm, setConfirm] = useState<ConfirmState>(null)
  const [confirmConsent, setConfirmConsent] = useState(false)
  const [faceConfirm, setFaceConfirm] = useState(false)
  const requestRef = useRef(0)

  const reload = useCallback(() => {
    setLoading(true)
    setFailed(false)
    setRevision((value) => value + 1)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const request = ++requestRef.current
    void loadTasks(controller.signal, fileId).then((value) => {
      if (controller.signal.aborted || request !== requestRef.current) return
      setTasks(mergeFileTasks(value.tasks))
    }).catch(() => {
      if (!controller.signal.aborted && request === requestRef.current) setFailed(true)
    }).finally(() => {
      if (!controller.signal.aborted && request === requestRef.current) setLoading(false)
    })
    return () => controller.abort()
  }, [fileId, revision])

  function openConfirm(job: ImageJob, action: JobActionKey) {
    if (busyId) return
    setFeedback(null)
    setConfirmConsent(false)
    setFaceConfirm(false)
    setConfirm({ job, action })
  }

  function closeConfirm() {
    if (busyId) return
    setConfirm(null)
    setConfirmConsent(false)
    setFaceConfirm(false)
  }

  async function runConfirm() {
    if (!confirm || busyId) return
    const { job, action } = confirm
    if (action === 'reprocess' && !confirmConsent) return
    if ((action === 'reprocess' || action === 'retry') && job.task === 'face.analysis' && !faceConfirm) return
    setBusyId(job.id)
    setFeedback(null)
    try {
      if (action === 'retry') {
        await api.retry(job.id, job.task === 'face.analysis' ? true : undefined)
        setFeedback({ text: 'Job queued for retry.' })
      } else if (action === 'cancel') {
        await api.cancelJob(job.id)
        setFeedback({ text: 'Queued job cancelled. It will not be processed.' })
      } else if (action === 'reprocess') {
        await api.reprocess(job.id, { consent: true, faceConsent: job.task === 'face.analysis' ? true : undefined })
        setFeedback({ text: 'Job queued for reprocessing with its original model and revision.' })
      } else {
        await api.deleteResult(job.id)
        setFeedback({ text: 'AI result deleted. The image itself was kept.' })
      }
      setConfirm(null)
      setConfirmConsent(false)
      setFaceConfirm(false)
      reload()
    } catch {
      setFeedback({ text: 'That action could not be completed. Refresh to check the current status before trying again.', error: true })
    } finally { setBusyId(null) }
  }

  return <div className="storage-stack" aria-labelledby="file-ai-tasks-title">
    <div className="storage-row">
      <div className="storage-min">
        <h4 id="file-ai-tasks-title" className="font-semibold">Image tasks</h4>
        <p className="storage-meta">Status for all six tasks on this image. Results are not included in this view.</p>
      </div>
      <Button type="button" size="sm" variant="outline" disabled={loading} aria-busy={loading} onClick={reload}>Refresh tasks</Button>
    </div>
    <StorageNotice feedback={feedback} />
    {loading && !tasks && <LoadingRegion label="Loading image tasks…" className="divide-y divide-line border-y border-line">
      {Array.from({ length: 6 }, (_, i) => <div key={i} className="space-y-2 py-3"><Bone w={155} h={21} /><Bone w="60%" h={16} /></div>)}
    </LoadingRegion>}
    {failed && <StorageNotice feedback={{ text: tasks ? 'Could not refresh image tasks. Showing the last known statuses.' : 'Could not load image tasks for this image.', error: true }} />}
    {tasks && <ul className="divide-y divide-line border-y border-line" aria-busy={loading}>
      {tasks.map((entry) => <li key={entry.task} className="space-y-2 py-3 [overflow-wrap:anywhere]">
        <p className="font-semibold">
          {entry.task === 'face.analysis' ? <><ScanFace size={15} aria-hidden="true" className="mr-1 inline" />{taskNames[entry.task]}</> : taskNames[entry.task]}
          {' · '}<span className="font-normal">{jobStatusLabels[entry.status]}</span>
        </p>
        {entry.jobs.length ? <ul className="space-y-2">
          {entry.jobs.map((job) => <li key={job.id} className="storage-stack">
            <p className="storage-meta">Model {job.modelId} · Revision {job.modelRevision} · Attempts: {job.attempt} · Updated <time dateTime={job.updatedAt}>{formatDate(job.updatedAt)}</time></p>
            {job.status === 'failed' && <p className="storage-meta">{workerErrorText(job.errorCode)}</p>}
            {job.status === 'cancelled' && <p className="storage-meta">No further processing is scheduled.</p>}
            {job.status === 'deleted' && <p className="storage-meta">AI result deleted; image kept.</p>}
            <JobRowButtons job={job} disabled={loading} busy={busyId === job.id} onAction={openConfirm} />
          </li>)}
        </ul> : <p className="storage-meta">Not started for this image.</p>}
      </li>)}
    </ul>}
    {confirm && <div className="storage-inset storage-stack" role="group" aria-label={`${jobActionLabels[confirm.action]} confirmation`}>
      <p className="font-semibold">{jobActionLabels[confirm.action]} {taskNames[confirm.job.task]}?</p>
      <p className="storage-meta">
        {confirm.action === 'cancel' ? 'A queued job will be cancelled and will not run.'
          : confirm.action === 'deleteResult' ? 'The stored AI result will be deleted. The image itself is kept; reprocessing can create a new result.'
          : 'This finished job will be queued again with the same task, model and revision.'}
      </p>
      <p className="storage-meta">Model {confirm.job.modelId} · Revision {confirm.job.modelRevision}</p>
      {confirm.action === 'reprocess' && <label className="storage-check items-start">
        <input type="checkbox" checked={confirmConsent} disabled={Boolean(busyId)} onChange={(event) => setConfirmConsent(event.target.checked)} />
        <span>I explicitly want to reprocess this job. Its previous result will be replaced when the new run completes.</span>
      </label>}
      {(confirm.action === 'reprocess' || confirm.action === 'retry') && confirm.job.task === 'face.analysis' && <label className="storage-check items-start">
        <input type="checkbox" checked={faceConfirm} disabled={Boolean(busyId) || (confirm.action === 'reprocess' && !confirmConsent)} onChange={(event) => setFaceConfirm(event.target.checked)} />
        <span>{confirm.action === 'retry' ? 'I allow face analysis on this private image preview again.' : 'I consent to face analysis for this reprocessing.'} {faceDisclosure}</span>
      </label>}
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={Boolean(busyId)} onClick={closeConfirm}>Cancel</Button>
        <Button type="button" variant={confirm.action === 'deleteResult' ? 'danger' : 'default'}
          disabled={Boolean(busyId) || (confirm.action === 'reprocess' && !confirmConsent) || ((confirm.action === 'reprocess' || confirm.action === 'retry') && confirm.job.task === 'face.analysis' && !faceConfirm)}
          onClick={() => void runConfirm()}>{busyId ? 'Working…' : jobActionLabels[confirm.action]}</Button>
      </div>
    </div>}
  </div>
}

function JobRowButtons({ job, disabled, busy, onAction }: {
  job: ImageJob
  disabled: boolean
  busy: boolean
  onAction: (job: ImageJob, action: JobActionKey) => void
}) {
  const actions = jobActions(job.status as JobStatus)
  if (!actions.length) return null
  return <div className="storage-actions">
    {actions.map((action) => <Button key={action} type="button" size="sm" variant={action === 'deleteResult' ? 'danger' : 'outline'}
      aria-label={`${jobActionLabels[action]}: ${taskNames[job.task as Task]}`}
      disabled={disabled || busy} onClick={() => onAction(job, action)}>{busy ? 'Working…' : jobActionLabels[action]}</Button>)}
  </div>
}
