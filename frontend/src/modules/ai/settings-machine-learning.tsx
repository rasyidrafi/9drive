import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { apiFetch, formatDate } from '@/lib/api'
import {
  createBackfillRunner, createMachineLearningApi, validateWorkerDraft, workerActions,
  taskNames, type DraftGrant, type Grant, type Target, type ImageJobs, type ImageWorker, type WorkerAction, type WorkerDraft,
} from './machine-learning'
import { StorageNotice, type Feedback } from '@/pages/storage-settings-ui'

const api = createMachineLearningApi(apiFetch)
const emptyGrant: DraftGrant = { task: '', modelId: '', modelRevision: '' }
const emptyWorker: WorkerDraft = { name: '', grants: [emptyGrant], maxConcurrency: '1' }
const describe = (grant: Grant) => `${taskNames[grant.task]} · ${grant.modelId} @ ${grant.modelRevision}`
const faceDisclosure = 'Face locations and biometric vectors are stored privately until the image is permanently deleted.'
const statusLabels = { pending: 'Pending enrollment', active: 'Active', paused: 'Paused', revoked: 'Revoked' }
const actionLabels = { paused: 'Pause worker', active: 'Activate worker', revoked: 'Revoke worker' }

function useSnapshot<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => {
    setLoading(true)
    setFailed(false)
    setRevision((value) => value + 1)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void read(controller.signal).then((value) => {
      if (!controller.signal.aborted) setData(value)
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [read, revision])

  return { data, setData, loading, failed, reload }
}

function RegisterWorker({ onClose, onRegistered, onUnconfirmed }: {
  onClose: () => void
  onRegistered: (worker: ImageWorker) => void
  onUnconfirmed: () => void
}) {
  const [draft, setDraft] = useState(emptyWorker)
  const grantsFace = draft.grants.some(grant => grant.task === 'face.analysis')
  const [faceConsent, setFaceConsent] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [attemptFailed, setAttemptFailed] = useState(false)
  const [registration, setRegistration] = useState<{ expiresAt: string; token: string | null } | null>(null)
  const [visible, setVisible] = useState(false)
  const request = useRef<AbortController | null>(null)
  const confirmation = useRef<HTMLParagraphElement>(null)

  useEffect(() => {
    // Remove a revealed token before the browser freezes this page for history navigation.
    const forgetToken = () => flushSync(onClose)
    window.addEventListener('pagehide', forgetToken)
    return () => { window.removeEventListener('pagehide', forgetToken); request.current?.abort() }
  }, [onClose])

  const expiresAt = registration?.expiresAt
  useEffect(() => {
    if (!expiresAt) return
    confirmation.current?.focus()
    const timer = window.setTimeout(() => setRegistration({ expiresAt, token: null }), Math.max(0, Date.parse(expiresAt) - Date.now()))
    return () => window.clearTimeout(timer)
  }, [expiresAt])

  async function register(event: FormEvent) {
    event.preventDefault()
    if (request.current || attemptFailed || registration) return
    const config = validateWorkerDraft(draft)
    if (typeof config === 'string') { setError(config); return }
    setError('')
    setSaving(true)
    const controller = new AbortController()
    request.current = controller
    try {
      const { worker, enrollmentToken } = await api.register({ ...config, faceConsent: faceConsent || undefined }, controller.signal)
      if (controller.signal.aborted) return
      onRegistered(worker)
      const expiry = worker.enrollmentExpiresAt
      if (!expiry || !Number.isFinite(Date.parse(expiry)) || !enrollmentToken) {
        setAttemptFailed(true)
        setError('The worker was added, but no valid enrollment token was received. Close this window and revoke that worker before registering a replacement.')
        return
      }
      setRegistration({ expiresAt: expiry, token: Date.parse(expiry) > Date.now() ? enrollmentToken : null })
    } catch {
      if (controller.signal.aborted) return
      setAttemptFailed(true)
      setError('Could not confirm registration. Close this window and check your workers. If a pending worker was created, revoke it before registering a replacement.')
      onUnconfirmed()
    } finally {
      request.current = null
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  function changeGrants(grants: DraftGrant[]) {
    setFaceConsent(false)
    setDraft({ ...draft, grants })
  }
  function updateGrant(index: number, fields: Partial<DraftGrant>) {
    changeGrants(draft.grants.map((grant, i) => index === i ? { ...grant, ...fields } : grant))
  }

  const close = () => { if (!saving) onClose() }
  function change(key: 'maxConcurrency' | 'name', value: string) {
    setDraft((previous) => ({ ...previous, [key]: value }))
  }

  return (
    <Dialog open title={registration ? 'One-time enrollment token' : 'Register worker'} className="storage-dialog" onClose={close}
      description={registration ? 'The worker is pending until it enrolls. Registering it does not queue or process any images.' : 'Register a worker you trust. Each task, model ID and revision must match the worker configuration exactly.'}>
      {registration ? <div className="storage-stack">
        <p className="storage-meta" ref={confirmation} tabIndex={-1} role="status">{registration.token
          ? <>Use this token once to set up your worker. It expires <time dateTime={registration.expiresAt}>{formatDate(registration.expiresAt)}</time> and is invalidated if you revoke the worker.</>
          : 'The enrollment token has expired. If this worker is still pending, revoke it and register a replacement.'}</p>
        {registration.token ? <>
          <p className="storage-meta">Closing this window hides the token permanently. If you lose it before enrolling, revoke the pending worker and register a replacement.</p>
          {visible && <label className="storage-field">Enrollment token<Input readOnly value={registration.token} autoComplete="off" spellCheck={false} onFocus={(event) => event.target.select()} /></label>}
        </> : null}
        <div className="storage-actions storage-actions--end">
          {registration.token && <Button type="button" variant="outline" aria-expanded={visible} onClick={() => setVisible((value) => !value)}>{visible ? 'Hide token' : 'Reveal token'}</Button>}
          <Button type="button" onClick={close}>Done</Button>
        </div>
      </div> : <form className="storage-stack" autoComplete="off" onSubmit={register}>
        <fieldset className="storage-stack" disabled={saving || attemptFailed}>
          <label className="storage-field">Worker name<Input required maxLength={80} value={draft.name} onChange={(event) => change('name', event.target.value)} /></label>
          <label className="storage-field">Maximum concurrent jobs<Input required type="number" min={1} max={8} step={1} value={draft.maxConcurrency} onChange={(event) => change('maxConcurrency', event.target.value)} /></label>
          {draft.grants.map((grant, i) => <fieldset key={i} className="storage-stack">
            <legend>Grant {i + 1}</legend>
            <label className="storage-field">Image task
              <select required value={grant.task} onChange={event => updateGrant(i, { task: event.target.value as DraftGrant['task'] })}>
                <option value="">Choose a task</option>
                {Object.entries(taskNames).map(([task, name]) => <option key={task} value={task}>{name}</option>)}
              </select>
            </label>
            <div className="storage-columns">
              <label className="storage-field">Model ID<Input required maxLength={96} autoCapitalize="off" spellCheck={false} value={grant.modelId} onChange={event => updateGrant(i, { modelId: event.target.value })} /></label>
              <label className="storage-field">Model revision<Input required maxLength={96} autoCapitalize="off" spellCheck={false} value={grant.modelRevision} onChange={event => updateGrant(i, { modelRevision: event.target.value })} /></label>
            </div>
            {draft.grants.length > 1 && <Button type="button" variant="ghost" onClick={() => changeGrants(draft.grants.filter((_, index) => index !== i))}>Remove grant {i + 1}</Button>}
          </fieldset>)}
          <Button type="button" variant="outline" disabled={draft.grants.length >= 32} onClick={() => changeGrants([...draft.grants, emptyGrant])}>Add grant</Button>
          {grantsFace && <label className="storage-check">
            <input type="checkbox" required checked={faceConsent} onChange={event => setFaceConsent(event.target.checked)} />
            I authorize this worker to analyze faces, including previously queued previews. {faceDisclosure}
          </label>}
        </fieldset>
        {error && <StorageNotice feedback={{ text: error, error: true }} />}
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" onClick={close} disabled={saving}>{attemptFailed ? 'Close' : 'Cancel'}</Button>
          {!attemptFailed && <Button type="submit" disabled={saving || (grantsFace && !faceConsent)}>{saving ? 'Registering…' : 'Register worker'}</Button>}
        </div>
      </form>}
    </Dialog>
  )
}

function WorkerList({ workers, changing, disabled, onAction }: {
  workers: ImageWorker[]
  changing: string | null
  disabled: boolean
  onAction: (worker: ImageWorker, action: WorkerAction) => void
}) {
  if (!workers.length) return <p className="storage-meta">You haven’t registered any workers.</p>

  return <ul className="divide-y divide-line border-y border-line">
    {workers.map((worker) => <li key={worker.id} className="storage-row gap-y-2 py-3">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="font-semibold">{worker.name} <span className="storage-meta font-normal">· {statusLabels[worker.status]}</span></p>
        <p className="storage-meta">Up to {worker.maxConcurrency} concurrent {worker.maxConcurrency === 1 ? 'job' : 'jobs'}</p>
        {worker.grants.map(grant => <p key={describe(grant)} className="storage-meta">{describe(grant)}</p>)}
        <details className="storage-meta"><summary className="cursor-pointer">Worker configuration (NINE_DRIVE_GRANTS)</summary><code>{JSON.stringify(worker.grants)}</code></details>
        {worker.status === 'pending' && worker.enrollmentExpiresAt ? <p className="storage-meta">Enrollment expires <time dateTime={worker.enrollmentExpiresAt}>{formatDate(worker.enrollmentExpiresAt)}</time>.</p>
          : <p className="storage-meta">{worker.lastSeenAt ? <>Last seen <time dateTime={worker.lastSeenAt}>{formatDate(worker.lastSeenAt)}</time></> : 'Never connected'}</p>}
      </div>
      <div className="storage-actions">
        {workerActions(worker.status).map((action) => <Button key={action} type="button" size="sm" variant={action === 'revoked' ? 'danger' : 'outline'}
          aria-label={`${actionLabels[action]}: ${worker.name}`} disabled={disabled} onClick={() => onAction(worker, action)}>{changing === worker.id ? 'Updating…' : actionLabels[action]}</Button>)}
      </div>
    </li>)}
  </ul>
}

function TryImage({ target, onClose, onFinished }: { target: Target; onClose: () => void; onFinished: () => void }) {
  const { data, loading, failed } = useSnapshot(api.recentImages)
  const [fileId, setFileId] = useState('')
  const { task } = target.grant
  const [faceConsent, setFaceConsent] = useState(false)
  const needsConsent = task === 'face.analysis' && !faceConsent
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  async function submit() {
    if (!fileId || saving || needsConsent) return
    setSaving(true)
    try {
      const { queued } = await api.enqueueImage({ ...target, faceConsent: faceConsent || undefined }, fileId)
      setFeedback({ text: queued ? 'One image queued. Refresh jobs to check its status.' : 'No new job. This image may already have a job or may no longer be available.' })
      onFinished()
    } catch {
      setFeedback({ text: 'Could not confirm queueing. Check the jobs list before retrying.', error: true })
    } finally { setSaving(false) }
  }
  return <Dialog open title="Try one image" className="storage-dialog" onClose={() => { if (!saving) onClose() }}
    description={`Workers matching ${describe(target.grant)} can receive the selected image’s 384 px preview.`}>
    <div className="storage-stack">
      {loading ? <p role="status">Loading recent images…</p> : failed ? <p role="alert">Could not load Gallery.</p> : !data?.files.length
        ? <p>No images available.</p> : <label className="storage-field">Recent Gallery image
          <select value={fileId} disabled={saving || Boolean(feedback)} onChange={event => { setFileId(event.target.value); setFaceConsent(false) }}>
            <option value="">Choose one image</option>
            {data.files.map(file => <option key={file.id} value={file.id}>{file.name} · {formatDate(file.galleryAt)} · {file.id.slice(0, 8)}</option>)}
          </select>
        </label>}
      {task === 'face.analysis' && !feedback && <label className="storage-check">
        <input type="checkbox" disabled={!fileId || saving} checked={faceConsent} onChange={event => setFaceConsent(event.target.checked)} />
        I allow face analysis on this image preview. {faceDisclosure}
      </label>}
      <StorageNotice feedback={feedback} />
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{feedback ? 'Done' : 'Cancel'}</Button>
        {!feedback && <Button type="button" disabled={saving || !fileId || needsConsent} onClick={() => void submit()}>{saving ? 'Queueing…' : 'Queue one preview'}</Button>}
      </div>
    </div>
  </Dialog>
}

type BackfillRunner = ReturnType<typeof createBackfillRunner>

function LibraryBackfill({ workers, runner, unavailable, onFinished }: {
  workers: ImageWorker[]
  runner: BackfillRunner
  unavailable: boolean
  onFinished: () => void
}) {
  const progress = useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot)
  const [selection, setSelection] = useState('')
  const [consent, setConsent] = useState(false)
  const [faceConsent, setFaceConsent] = useState(false)
  const [trial, setTrial] = useState<Target | null>(null)
  const choices = workers.filter(worker => worker.status === 'active').flatMap(worker =>
    worker.grants.map(grant => ({ key: `${worker.id}:${describe(grant)}`, label: `${worker.name} · ${describe(grant)}`, target: { workerId: worker.id, grant } })))
  const current = choices.find(choice => choice.key === selection)?.target
  const target = progress.target ?? current
  const canRun = Boolean(current) && !unavailable
  const face = target?.grant.task === 'face.analysis'
  const confirmed = consent && (!face || faceConsent)
  const inProgress = progress.phase === 'running' || progress.phase === 'pausing'

  useEffect(() => {
    window.addEventListener('pagehide', runner.pause)
    return () => { window.removeEventListener('pagehide', runner.pause); runner.cancel() }
  }, [runner])
  useEffect(() => {
    if (inProgress && !current) runner.pause()
  }, [inProgress, runner, current])

  function clearConsent() { setConsent(false); setFaceConsent(false) }
  function queue() {
    if (!current || !canRun || !confirmed) return
    clearConsent()
    void runner.run({ ...current, faceConsent: faceConsent || undefined }, confirmed).then(onFinished)
  }

  return <div className="storage-stack" aria-labelledby="ml-backfill-title">
    <div>
      <h4 id="ml-backfill-title" className="font-semibold">Queue image tasks</h4>
      <p className="storage-meta" id="ml-backfill-scope">Only active images you own are eligible. All your workers matching the task, model and revision can receive private 384 px WebP previews. Results are stored until permanent image deletion. No originals or videos are sent.</p>
    </div>
    {!choices.length && !progress.target ? <p className="storage-meta">Enroll or activate a worker before queueing images.</p> : <>
      <label className="storage-field">Worker profile
        <select value={selection} disabled={unavailable || Boolean(progress.target)} onChange={event => { setSelection(event.target.value); clearConsent() }}>
          <option value="">Choose an active worker and grant</option>
          {progress.target && !current && <option value={selection}>{describe(progress.target.grant)} (inactive)</option>}
          {choices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
        </select>
      </label>
      {!progress.target && <div className="storage-actions">
        <Button type="button" variant="outline" disabled={!canRun} onClick={() => { clearConsent(); setTrial(current ?? null) }}>Try one image</Button>
      </div>}
      {trial && <TryImage target={trial} onClose={() => setTrial(null)} onFinished={onFinished} />}
      {target && progress.phase !== 'complete' && !inProgress && <>
        <label className="storage-check items-start">
          <input type="checkbox" checked={consent && canRun} disabled={!canRun} aria-describedby="ml-backfill-scope" onChange={event => setConsent(event.target.checked)} />
          <span>I allow {describe(target.grant)} on previews of all eligible images in my library.</span>
        </label>
        {face && <label className="storage-check">
          <input type="checkbox" disabled={!canRun} checked={faceConsent && canRun} onChange={event => setFaceConsent(event.target.checked)} />
          I consent to biometric processing for the entire library. {faceDisclosure}
        </label>}
      </>}
      {target && <div className="storage-actions">
        {inProgress ? <Button type="button" variant="outline" disabled={progress.phase === 'pausing'} onClick={runner.pause}>{progress.phase === 'pausing' ? 'Pausing…' : 'Pause queueing'}</Button>
          : progress.phase !== 'complete' && <Button type="button" onClick={queue} disabled={!canRun || !confirmed}>{progress.target ? 'Resume queueing' : 'Queue my library'}</Button>}
        {progress.target && !inProgress && <Button type="button" variant="ghost" onClick={() => { clearConsent(); runner.reset() }}>Clear scan progress</Button>}
      </div>}
    </>}
    {progress.phase !== 'idle' && <p className="storage-meta" role="status">
      {progress.phase === 'running' ? 'Queueing in batches…' : progress.phase === 'pausing' ? 'Pausing after the current batch…'
        : progress.phase === 'paused' ? 'Queueing paused.' : progress.phase === 'complete' ? 'Library scan complete.' : 'Library scan stopped.'}{' '}
      {progress.queued.toLocaleString()} {progress.queued === 1 ? 'job' : 'jobs'} added in {progress.batches.toLocaleString()} confirmed {progress.batches === 1 ? 'batch' : 'batches'}.
    </p>}
    {progress.phase === 'failed' && <StorageNotice feedback={{ text: 'Could not confirm the next batch. Resume queueing to retry it without duplicating existing jobs.', error: true }} />}
    {target && <p className="storage-meta">Each request considers up to 100 images. Pausing or leaving Settings stops further batches, not jobs already queued or a batch the server has received. Scan progress is kept only on this page.</p>}
  </div>
}

const jobLabels = { queued: 'Queued', leased: 'In progress', completed: 'Completed', failed: 'Failed' } as const
const jobStatuses = ['queued', 'leased', 'completed', 'failed'] as const
const workerErrors = new Map([
  ['UNSUPPORTED', 'The worker does not support this image.'],
  ['INVALID_INPUT', 'The worker could not read the image preview.'],
  ['TEMPORARY', 'A temporary processing error occurred.'],
  ['INFERENCE_FAILED', 'The worker could not process the preview.'],
  ['LEASE_EXPIRED', 'The worker did not finish the job in time.'],
  ['WORKER_PAUSED', 'The worker was paused before the job could finish.'],
  ['WORKER_REVOKED', 'The worker was revoked before the job could finish.'],
])

function ImageJobsPanel({ snapshot }: { snapshot: ReturnType<typeof useSnapshot<ImageJobs>> }) {
  const { data, loading, failed, reload } = snapshot
  const [retrying, setRetrying] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)

  async function retry(id: string) {
    const job = data?.jobs.find(job => job.id === id && job.status === 'failed')
    if (retrying || !job) return
    const face = job.task === 'face.analysis'
    if (face && !window.confirm(`Allow face analysis on this private image preview again? ${faceDisclosure}`)) return
    setRetrying(id)
    setFeedback(null)
    try {
      await api.retry(id, face || undefined)
      setFeedback({ text: 'Image job queued for retry.' })
      reload()
    } catch {
      setFeedback({ text: 'Could not retry this job. Refresh the jobs list to check its current status.', error: true })
    } finally {
      setRetrying(null)
    }
  }

  return <div className="storage-stack">
    <div className="storage-row">
      <div className="storage-min"><h4 className="font-semibold">Image jobs</h4><p className="storage-meta">Retry uses the original task, model and revision. All results are stored privately until permanent image deletion. Only classification labels are shown.</p></div>
      <Button type="button" size="sm" variant="outline" disabled={loading} onClick={reload}>{loading ? 'Loading jobs…' : 'Refresh jobs'}</Button>
    </div>
    {loading && !data && <p className="storage-meta" role="status">Loading image jobs…</p>}
    {failed && <StorageNotice feedback={{ text: data ? 'Could not refresh image jobs. Showing the last results.' : 'Could not load image jobs.', error: true }} />}
    <StorageNotice feedback={feedback} />
    {data && <div className="storage-stack" aria-busy={loading}>
      <dl className="storage-inset grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Image job counts">
        {jobStatuses.map((status) => <div key={status}><dt className="storage-meta">{jobLabels[status]}</dt><dd className="font-semibold tabular-nums">{data.counts[status].toLocaleString()}</dd></div>)}
      </dl>
      {data.jobs.length ? <div>
        <h5 className="font-semibold">Latest jobs</h5>
        <p className="storage-meta">Up to 50 most recently updated jobs.</p>
        <ul className="mt-2 divide-y divide-line border-y border-line">
          {data.jobs.map((job) => <li key={job.id} className="space-y-2 py-3 [overflow-wrap:anywhere]">
            <div className="storage-row gap-y-2">
              <div className="min-w-0">
                <p className="font-semibold">{taskNames[job.task]} · {jobLabels[job.status]} <span className="storage-meta font-normal">· Image {job.fileId}</span></p>
                <p className="storage-meta">Model {job.modelId} · Revision {job.modelRevision} · Attempts: {job.attempt} · Updated <time dateTime={job.updatedAt}>{formatDate(job.updatedAt)}</time></p>
              </div>
              {job.status === 'failed' && <Button type="button" variant="outline" size="sm" disabled={Boolean(retrying) || loading || failed} aria-label={`Retry job for image ${job.fileId}`} onClick={() => void retry(job.id)}>{retrying === job.id ? 'Retrying…' : 'Retry job'}</Button>}
            </div>
            {job.status === 'failed' && <p className="storage-meta">{workerErrors.get(job.errorCode ?? '') ?? 'Image processing did not complete.'}</p>}
            {job.task === 'image.classification' && job.status === 'completed' && (job.result?.labels?.length ? <details className="storage-meta">
              <summary className="cursor-pointer font-semibold text-ink">View labels ({job.result.labels.length})</summary>
              <ul className="mt-1 list-disc pl-5">
                {job.result.labels.map(({ label, score }) => <li key={label}>{label} · {score.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 })}</li>)}
              </ul>
            </details> : <p className="storage-meta">No labels returned.</p>)}
          </li>)}
        </ul>
      </div> : <p className="storage-meta">No image jobs yet.</p>}
    </div>}
  </div>
}

export function AdminExtension() {
  const workers = useSnapshot(api.workers)
  const jobs = useSnapshot(api.jobs)
  const [runner] = useState(() => createBackfillRunner(api.backfill))
  const [register, setRegister] = useState(false)
  const [revoke, setRevoke] = useState<ImageWorker | null>(null)
  const [changing, setChanging] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const closeRegistration = useCallback(() => setRegister(false), [])

  function saveWorker(worker: ImageWorker) {
    workers.setData((previous) => {
      const list = previous?.workers ?? []
      return { workers: list.some((row) => row.id === worker.id) ? list.map((row) => row.id === worker.id ? worker : row) : [worker, ...list] }
    })
  }

  async function changeStatus(worker: ImageWorker, action: WorkerAction) {
    if (changing || !workerActions(worker.status).includes(action)) return
    setChanging(worker.id)
    setFeedback(null)
    if (runner.getSnapshot().target?.workerId === worker.id && action !== 'active') runner.pause()
    try {
      const { worker: updated } = await api.changeWorker(worker.id, action)
      saveWorker(updated)
      setRevoke(null)
      setFeedback({ text: `${updated.name}: ${statusLabels[updated.status]}.` })
      jobs.reload()
    } catch {
      setFeedback({ text: 'Could not change worker status. Refresh the worker list to check its current status.', error: true })
    } finally {
      setChanging(null)
    }
  }

  return <section id="machine-learning" className="storage-stack" aria-labelledby="ml-title">
    <div><h3 id="ml-title">Machine learning</h3><p className="storage-meta">Optional image processing using workers you run. Registering a worker does not enable automatic indexing. Images are queued only when you ask.</p></div>
    <div className="storage-stack">
      <div className="storage-row">
        <div className="storage-min"><h4 className="font-semibold">My workers</h4><p className="storage-meta">Workers are private to your account. Only register workers you control and trust.</p></div>
        <div className="storage-actions">
          <Button type="button" variant="outline" size="sm" disabled={workers.loading || Boolean(changing)} onClick={workers.reload}>{workers.loading ? 'Loading workers…' : 'Refresh workers'}</Button>
          <Button type="button" size="sm" disabled={workers.loading || workers.failed || Boolean(changing)} onClick={() => setRegister(true)}>Register worker</Button>
        </div>
      </div>
      {workers.loading && !workers.data && <p className="storage-meta" role="status">Loading your workers…</p>}
      {workers.failed && <StorageNotice feedback={{ text: workers.data ? 'Could not refresh your workers. Showing the last known statuses.' : 'Could not load your workers.', error: true }} />}
      {!revoke && <StorageNotice feedback={feedback} />}
      {workers.data && <WorkerList workers={workers.data.workers} changing={changing} disabled={workers.loading || workers.failed || Boolean(changing)} onAction={(worker, action) => {
        if (action === 'revoked') { setFeedback(null); setRevoke(worker) }
        else void changeStatus(worker, action)
      }} />}
      <p className="storage-meta">Pausing or revoking a worker releases its in-progress jobs. Other active workers matching the task, model and revision can still process them.</p>
    </div>
    {workers.data && <LibraryBackfill workers={workers.data.workers} unavailable={workers.loading || workers.failed || Boolean(changing)} runner={runner} onFinished={jobs.reload} />}
    <ImageJobsPanel snapshot={jobs} />
    {register && <RegisterWorker onClose={closeRegistration} onRegistered={saveWorker} onUnconfirmed={workers.reload} />}
    <Dialog open={Boolean(revoke)} title="Revoke worker?" description="This permanently disables this worker’s credentials or enrollment token. To reconnect it, register a new worker." className="storage-dialog"
      onClose={() => { if (!changing) { setFeedback(null); setRevoke(null) } }}>
      {revoke && <div className="storage-stack">
        <p className="storage-inset font-semibold [overflow-wrap:anywhere]">{revoke.name}</p>
        <StorageNotice feedback={feedback} />
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={Boolean(changing)} onClick={() => { setFeedback(null); setRevoke(null) }}>Cancel</Button>
          <Button type="button" variant="danger" disabled={Boolean(changing)} onClick={() => void changeStatus(revoke, 'revoked')}>{changing ? 'Revoking…' : 'Revoke worker'}</Button>
        </div>
      </div>}
    </Dialog>
  </section>
}
