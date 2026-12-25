import { useToast } from '@/components/ui/toast'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { Bone, Lines, LoadingRegion, Skeleton } from '@/components/ui/skeleton'
import { flushSync } from 'react-dom'
import { BrainCircuit, Captions, ScanFace, ScanSearch, ScanText, Shapes, Tags } from 'lucide-react'
import { Link, useLocation } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { apiFetch, formatDate } from '@/lib/api'
import {
  classificationNodeCount, createBackfillRunner, createMachineLearningApi, validateWorkerDraft, workerActions,
  taskNames, taskOrder, faceDisclosure, jobActions, jobStatusLabels, workerErrorText,
  isPolicyDirty, policyDraft, validatePolicyDraft, isModelAgnosticTask, isExactTarget, describeGrant,
  describeJob, jobModelText, reprocessDescription, reprocessedFeedback, taskIsAvailable,
  modelPresets, findModelPreset, presetSelectValue, CUSTOM_MODEL_PRESET,
  type AiPolicy, type DraftGrant, type ImageJob, type Target, type ImageJobs, type ImageWorker, type WorkerAction, type WorkerDraft, type ExactModelTask,
} from './machine-learning'
import { StorageNotice, type Feedback } from '@/pages/storage-settings-ui'
import { createVectorIndexPanelSettings, VectorIndexPanel } from './vector-index-panel'
import { PeopleSettings } from './people/settings'

const api = createMachineLearningApi(apiFetch)
const emptyGrant: DraftGrant = { task: '', modelId: '', modelRevision: '' }
const emptyWorker: WorkerDraft = { name: '', grants: [emptyGrant], maxConcurrency: '1' }
const statusLabels = { pending: 'Pending enrollment', active: 'Active', paused: 'Paused', revoked: 'Revoked' }
const actionLabels = { paused: 'Pause worker', active: 'Activate worker', revoked: 'Revoke worker' }
const jobActionLabels = { retry: 'Retry job', cancel: 'Cancel job', reprocess: 'Reprocess job', deleteResult: 'Delete result' } as const
type JobActionKey = keyof typeof jobActionLabels

const taskDetails = {
  'image.classification': [Tags, 'Label images by category'],
  'image.object_detection': [Shapes, 'Locate objects in an image'],
  'image.ocr': [ScanText, 'Read text in images'],
  'image.caption': [Captions, 'Write a short description'],
  'image.embedding': [ScanSearch, 'Create vectors for similarity search'],
  'face.analysis': [ScanFace, 'Locate faces and create biometric vectors'],
} as const

/** Shared lifecycle buttons for queued/completed/terminal jobs; reprocess and face consent are explicit. */
function JobActionButtons({ job, disabled, busy, onAction }: {
  job: ImageJob
  disabled: boolean
  busy: boolean
  onAction: (job: ImageJob, action: JobActionKey) => void
}) {
  const actions = jobActions(job.status)
  if (!actions.length) return null
  return <div className="storage-actions">
    {actions.map((action) => <Button key={action} type="button" size="sm" variant={action === 'deleteResult' ? 'danger' : 'outline'}
      aria-label={`${jobActionLabels[action]}: ${taskNames[job.task]} job`} disabled={disabled || busy}
      onClick={() => onAction(job, action)}>{busy ? 'Working…' : jobActionLabels[action]}</Button>)}
  </div>
}

/** Automatic processing policy (Phase 2 B). All six tasks may stay blank and disabled. Any-model tasks need no model here and match workers by task only; Image embedding and Face analysis stay exact. */
function AutomaticPolicyPanel({ snapshot, workers, onSaved }: { snapshot: ReturnType<typeof useSnapshot<AiPolicy>>; workers: ImageWorker[] | null; onSaved: () => void }) {
  const { notify, toast } = useToast()
  const { data, loading, failed, reload } = snapshot
  const [draft, setDraft] = useState<AiPolicy | null>(null)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const dirty = Boolean(data && draft && isPolicyDirty(draft, data))
  const withdrawing = data?.consent && draft && (!draft.consent || (data.faceConsent && !draft.faceConsent)
    || data.tasks.some(saved => saved.enabled && draft.tasks.some(row => row.task === saved.task && !row.enabled)))
  const disabled = Boolean(saving || loading || failed || !data)
  const enabledCount = draft?.tasks.filter((row) => row.enabled && (row.task !== 'face.analysis' || draft.faceConsent)).length ?? 0

  useEffect(() => {
    if (data && !draft) setDraft(policyDraft(data))
  }, [data, draft])

  function updateTask(task: AiPolicy['tasks'][number]['task'], fields: Partial<AiPolicy['tasks'][number]>) {
    setFeedback(null)
    setDraft((previous) => previous ? {
      ...previous,
      faceConsent: task === 'face.analysis' && fields.enabled === false ? false : previous.faceConsent,
      tasks: previous.tasks.map((row) => row.task === task ? { ...row, ...fields } : row),
    } : previous)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!draft || saving || failed || !data) return
    // Invalid unsaved model edits must not prevent withdrawal of consent.
    // Hidden fields must not block saving or overwrite the last saved model.
    const tasks = draft.tasks.map(row => {
      if (row.enabled || isModelAgnosticTask(row.task)) return row
      const saved = data.tasks.find(item => item.task === row.task)
      return { ...row, modelId: saved?.modelId ?? '', modelRevision: saved?.modelRevision ?? '' }
    })
    const result = validatePolicyDraft(draft.consent ? { ...draft, tasks } : { ...data, consent: false, faceConsent: false })
    if (typeof result === 'string') { setFeedback({ text: result, error: true }); return }
    setSaving(true)
    setFeedback(null)
    try {
      const saved = await api.savePolicy(result)
      snapshot.setData(saved)
      setDraft(policyDraft(saved))
      notify('Automatic processing saved.')
      onSaved()
    } catch {
      setFeedback({ text: 'Could not confirm the change. Reload to verify your saved settings.', error: true })
    } finally { setSaving(false) }
  }

  function resetDraft() {
    if (saving || !data) return
    setDraft(policyDraft(data))
    setFeedback(null)
  }

  return <div className="storage-stack" aria-labelledby="ml-policy-title">
    <div className="storage-row">
      <h4 id="ml-policy-title" className="font-semibold">Automatic processing</h4>
      {draft?.consent && <span className="storage-meta" role="status">{enabledCount} of {draft.tasks.length} tasks enabled</span>}
    </div>
    {toast}
    {!draft && !failed && <Skeleton variant="checks" count={1} label="Loading automatic processing settings…" />}
    {failed && <div className="storage-row"><StorageNotice feedback={{ text: data ? 'Could not refresh automatic processing. Showing the last known settings — saving is paused until a refresh succeeds.' : 'Could not load automatic processing settings.', error: true }} /><Button type="button" variant="outline" size="sm" disabled={loading} onClick={reload}>{loading ? 'Retrying…' : 'Retry'}</Button></div>}
    <StorageNotice feedback={feedback} />
    {draft && <form className="storage-stack" autoComplete="off" onSubmit={save}>
      <fieldset className="storage-stack" disabled={disabled}>
        <label className="storage-check cursor-pointer rounded-[10px] bg-inset px-3 py-2">
          <input type="checkbox" checked={draft.consent} onChange={(event) => { setFeedback(null); setDraft({ ...draft, consent: event.target.checked, faceConsent: event.target.checked ? draft.faceConsent : false }) }} />
          <span>I allow automatic image processing for new uploads.</span>
        </label>
        {draft.consent && <>
          {[{ group: 'Any model', anyModel: true }, { group: 'Specific model required', anyModel: false }].map(({ group, anyModel }) => <div key={group}>
            <h5 className="storage-meta mb-1 font-semibold">{group}</h5>
            <ul className={anyModel ? 'grid gap-x-6 md:grid-cols-2' : ''}>
            {draft.tasks.filter(row => isModelAgnosticTask(row.task) === anyModel).map((row) => {
              const face = row.task === 'face.analysis'
              const [Icon, description] = taskDetails[row.task]
              const preset = anyModel ? undefined : findModelPreset(row.task as ExactModelTask, row.modelId, row.modelRevision)
              const selectedPreset = anyModel ? '' : presetSelectValue(row.task as ExactModelTask, row.modelId, row.modelRevision)
              const availability = workers === null ? null : taskIsAvailable(row.task, workers, row.modelId, row.modelRevision)
              const status = face && !draft.faceConsent ? 'Awaiting consent'
                : !anyModel && (!row.modelId || !row.modelRevision) ? 'Enter model details'
                : availability === false ? 'Waiting for a worker' : null
              return <li key={row.task} className="min-w-0 border-t border-line">
                <label className="storage-check my-1 cursor-pointer rounded-[10px] px-3 py-2 hover:bg-inset focus-within:bg-inset">
                  <Icon size={17} aria-hidden="true" className={row.enabled ? 'shrink-0 text-accent' : 'shrink-0 text-dim'} />
                  <span className="flex-1">
                    <span className="block font-semibold">{taskNames[row.task]}</span>
                    <span className="storage-meta block">{description}</span>
                    {row.enabled && status && <span className="block text-xs text-accent">{status}</span>}
                  </span>
                  <input type="checkbox" aria-label={taskNames[row.task]} checked={row.enabled} onChange={(event) => updateTask(row.task, { enabled: event.target.checked })} />
                </label>
                {!anyModel && row.enabled && <div className="storage-stack px-3 pb-3 sm:pl-9">
                  <label className="storage-field">Model preset
                    <select value={selectedPreset}
                      onChange={(event) => {
                        const preset = modelPresets[row.task as ExactModelTask].find((item) => item.value === event.target.value)
                        if (preset) updateTask(row.task, { modelId: preset.modelId, modelRevision: preset.modelRevision })
                        else if (event.target.value === '') updateTask(row.task, { modelId: '', modelRevision: '' })
                        else setFeedback(null) // Custom: keep the typed values as-is
                      }}>
                      <option value="">Choose a preset…</option>
                      {modelPresets[row.task as ExactModelTask].map((preset) => <option key={preset.value} value={preset.value}>{preset.label}</option>)}
                      <option value={CUSTOM_MODEL_PRESET}>Custom…</option>
                    </select>
                    {preset
                      ? <span className="storage-meta">{preset.meta}{preset.note ? ` — ${preset.note}` : ''}</span>
                      : selectedPreset === CUSTOM_MODEL_PRESET
                        ? <span className="storage-meta">Custom model — type the exact ID and revision your worker uses.</span> : null}
                  </label>
                  <div className="storage-columns">
                    <label className="storage-field">Default model ID<Input maxLength={96} autoCapitalize="off" spellCheck={false} value={row.modelId} onChange={(event) => updateTask(row.task, { modelId: event.target.value })} /></label>
                    <label className="storage-field">Default model revision<Input maxLength={96} autoCapitalize="off" spellCheck={false} value={row.modelRevision} onChange={(event) => updateTask(row.task, { modelRevision: event.target.value })} /></label>
                  </div>
                  {preset?.warn && <p className="storage-notice" role="status"><span>{preset.warn}</span></p>}
                  {face && <label className="storage-check">
                    <input type="checkbox" checked={draft.faceConsent} onChange={(event) => { setFeedback(null); setDraft({ ...draft, faceConsent: event.target.checked }) }} />
                    <span>I consent to automatic face analysis for new uploads. <span className="storage-meta block">{faceDisclosure}</span></span>
                  </label>}
                </div>}
              </li>
            })}
            </ul>
          </div>)}
        </>}
        {withdrawing && <p className="storage-meta">Turning off processing or a task cancels its queued automatic jobs. Running jobs may finish. Manual jobs and saved results stay.</p>}
      </fieldset>
      {dirty && <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={disabled || !dirty} onClick={resetDraft}>Reset changes</Button>
        <Button type="submit" disabled={disabled || !dirty}>{saving ? 'Saving…' : 'Save automatic processing'}</Button>
      </div>}
    </form>}
  </div>
}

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
      description={registration ? 'The worker is pending until it enrolls. Registering it does not queue or process any images.' : 'Register a worker you trust. Any-model tasks enroll by task only; the worker supplies its actual model on its host. Image embedding and Face analysis must match exactly.'}>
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
            {grant.task && (isModelAgnosticTask(grant.task) ? <p className="storage-meta">The worker reports its model when it connects.</p> : <div className="storage-columns">
              <label className="storage-field">Model ID<Input required maxLength={96} autoCapitalize="off" spellCheck={false} value={grant.modelId} onChange={event => updateGrant(i, { modelId: event.target.value })} /></label>
              <label className="storage-field">Model revision<Input required maxLength={96} autoCapitalize="off" spellCheck={false} value={grant.modelRevision} onChange={event => updateGrant(i, { modelRevision: event.target.value })} /></label>
            </div>)}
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
  if (!workers.length) return <CompactEmptyState illustration="workers" title="No workers registered" description="Register a trusted worker to process image tasks." />

  return <ul className="divide-y divide-line border-y border-line">
    {workers.map((worker) => <li key={worker.id} className="storage-row gap-y-2 py-3">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="font-semibold">{worker.name} <span className="storage-meta font-normal">· {statusLabels[worker.status]}</span></p>
        <p className="storage-meta">Up to {worker.maxConcurrency} concurrent {worker.maxConcurrency === 1 ? 'job' : 'jobs'}</p>
        <details className="storage-meta">
          <summary>Worker configuration</summary>
          {worker.grants.map((grant, i) => <p key={i}>{describeGrant(grant)}</p>)}
          {worker.grants.some(grant => isModelAgnosticTask(grant.task) && !grant.modelId) && <p>On the worker host, fill in the blank model IDs and revisions below before registering.</p>}
          <code>NINE_DRIVE_GRANTS={JSON.stringify(worker.grants)}</code>
        </details>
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
    description={isExactTarget(target)
      ? `Workers matching ${describeGrant(target.grant)} can receive a private preview up to ${['face.analysis', 'image.ocr'].includes(target.grant.task) ? 1536 : 384} px.`
      : `Any active worker with this task can receive a private preview up to ${['face.analysis', 'image.ocr'].includes(target.grant.task) ? 1536 : 384} px.`}>
    <div className="storage-stack">
      {loading ? <Skeleton variant="field" label="Loading recent images…" /> : failed ? <p role="alert">Could not load Gallery.</p> : !data?.files.length
        ? <CompactEmptyState illustration="gallery" title="No images available" description="Upload an image to try this task." /> : <label className="storage-field">Recent Gallery image
          <select value={fileId} disabled={saving || Boolean(feedback)} onChange={event => { setFileId(event.target.value); setFaceConsent(false) }}>
            <option value="">Choose one image</option>
            {data.files.map(file => <option key={file.id} value={file.id}>{file.name} · {formatDate(file.galleryAt)} · {file.id.slice(0, 8)}</option>)}
          </select>
        </label>}
      {Boolean(data?.files.length) && task === 'face.analysis' && !feedback && <label className="storage-check">
        <input type="checkbox" disabled={!fileId || saving} checked={faceConsent} onChange={event => setFaceConsent(event.target.checked)} />
        I allow face analysis on this image preview. {faceDisclosure}
      </label>}
      <StorageNotice feedback={feedback} />
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{feedback ? 'Done' : 'Cancel'}</Button>
        {Boolean(data?.files.length) && !feedback && <Button type="button" disabled={saving || !fileId || needsConsent} onClick={() => void submit()}>{saving ? 'Queueing…' : 'Queue one preview'}</Button>}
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
  // Image embedding and Face analysis queue through an approved worker and its
  // exact grant; the four any-model tasks queue by task alone, no worker needed.
  const choices = workers.filter(worker => worker.status === 'active').flatMap(worker =>
    worker.grants.filter(grant => !isModelAgnosticTask(grant.task))
      .map(grant => ({ key: `${worker.id}:${describeGrant(grant)}`, label: `${worker.name} · ${describeGrant(grant)}`, target: { workerId: worker.id, grant } as Target })))
  const taskChoices = taskOrder.filter(isModelAgnosticTask)
    .map(task => ({ key: task, label: `${taskNames[task]} · any model`, target: { grant: { task } } as Target }))
  const current = [...taskChoices, ...choices].find(choice => choice.key === selection)?.target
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
    const queuedTarget: Target = isExactTarget(current)
      ? { ...current, faceConsent: faceConsent || undefined }
      : current
    clearConsent()
    void runner.run(queuedTarget, confirmed).then(onFinished)
  }

  return <div className="storage-stack" aria-labelledby="ml-backfill-title">
    <div>
      <h4 id="ml-backfill-title" className="font-semibold">Queue image tasks</h4>
      {target && <p className="storage-meta" id="ml-backfill-scope">Workers receive private previews of your active images only, never originals or videos.</p>}
    </div>
    <div className="storage-stack">
      <label className="storage-field">Image task
        <select value={selection} disabled={unavailable || Boolean(progress.target)} onChange={event => { setSelection(event.target.value); clearConsent() }}>
          <option value="">Choose a task</option>
          {progress.target && !current && <option value={selection}>{describeGrant(progress.target.grant)}{'workerId' in progress.target ? ' (inactive)' : ''}</option>}
          <optgroup label="Any model — no worker selection">
            {taskChoices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
          </optgroup>
          {choices.length > 0 && <optgroup label="Exact model and revision">
            {choices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
          </optgroup>}
        </select>
      </label>
      {target && !isExactTarget(target) && <p className="storage-meta">No worker selected — queued jobs wait for any active worker with this task.</p>}
      {!progress.target && <div className="storage-actions">
        <Button type="button" variant="outline" disabled={!canRun} onClick={() => { clearConsent(); setTrial(current ?? null) }}>Try one image</Button>
      </div>}
      {trial && <TryImage target={trial} onClose={() => setTrial(null)} onFinished={onFinished} />}
      {target && progress.phase !== 'complete' && !inProgress && <>
        <label className="storage-check items-start">
          <input type="checkbox" checked={consent && canRun} disabled={!canRun} aria-describedby="ml-backfill-scope" onChange={event => setConsent(event.target.checked)} />
          <span>I allow {describeGrant(target.grant)} on previews of all eligible images in my library.</span>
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
    </div>
    {progress.phase !== 'idle' && <p className="storage-meta" role="status">
      {progress.phase === 'running' ? 'Queueing in batches…' : progress.phase === 'pausing' ? 'Pausing after the current batch…'
        : progress.phase === 'paused' ? 'Queueing paused.' : progress.phase === 'complete' ? 'Library scan complete.' : 'Library scan stopped.'}{' '}
      {progress.queued.toLocaleString()} {progress.queued === 1 ? 'job' : 'jobs'} added in {progress.batches.toLocaleString()} confirmed {progress.batches === 1 ? 'batch' : 'batches'}.
    </p>}
    {progress.phase === 'failed' && <StorageNotice feedback={{ text: 'Could not confirm the next batch. Resume queueing to retry it without duplicating existing jobs.', error: true }} />}
    {target && <p className="storage-meta">Pausing or leaving Settings stops future batches only. Leaving clears scan progress.</p>}
  </div>
}

const jobLabels = jobStatusLabels
const jobStatuses = ['queued', 'leased', 'completed', 'failed', 'cancelled', 'deleted'] as const

function ImageJobsPanel({ snapshot }: { snapshot: ReturnType<typeof useSnapshot<ImageJobs>> }) {
  const { data, loading, failed, reload } = snapshot
  const [busyId, setBusyId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [pending, setPending] = useState<{ job: ImageJobs['jobs'][number]; action: JobActionKey } | null>(null)
  const [confirmConsent, setConfirmConsent] = useState(false)
  const [faceConfirm, setFaceConfirm] = useState(false)

  function openAction(job: ImageJobs['jobs'][number], action: JobActionKey) {
    if (busyId) return
    setFeedback(null)
    setConfirmConsent(false)
    setFaceConfirm(false)
    setPending({ job, action })
  }

  function closeAction() {
    if (busyId) return
    setPending(null)
    setConfirmConsent(false)
    setFaceConfirm(false)
  }

  async function runPending() {
    if (!pending || busyId) return
    const { job, action } = pending
    if (action === 'reprocess' && !confirmConsent) return
    if (action === 'reprocess' && job.task === 'face.analysis' && !faceConfirm) return
    setBusyId(job.id)
    setFeedback(null)
    try {
      if (action === 'retry') {
        await api.retry(job.id, job.task === 'face.analysis' ? true : undefined)
        setFeedback({ text: 'Image job queued for retry.' })
      } else if (action === 'cancel') {
        await api.cancelJob(job.id)
        setFeedback({ text: 'Queued job cancelled. It will not be processed.' })
      } else if (action === 'reprocess') {
        await api.reprocess(job.id, { consent: true, faceConsent: job.task === 'face.analysis' ? true : undefined })
        setFeedback({ text: reprocessedFeedback(job) })
      } else {
        await api.deleteResult(job.id)
        setFeedback({ text: 'AI result deleted. The image itself was kept.' })
      }
      setPending(null)
      setConfirmConsent(false)
      setFaceConfirm(false)
      reload()
    } catch {
      setFeedback({ text: 'That action could not be completed. Refresh the jobs list to check the current status before trying again.', error: true })
    } finally { setBusyId(null) }
  }

  return <div className="storage-stack">
    <div className="storage-row">
      <div className="storage-min"><h4 className="font-semibold">Image jobs</h4></div>
      <Button type="button" size="sm" variant="outline" disabled={loading} aria-busy={loading} onClick={reload}>Refresh jobs</Button>
    </div>
    {loading && !data && <LoadingRegion className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" label="Loading image jobs…">
      {jobStatuses.map(status => <Lines key={status} />)}
    </LoadingRegion>}
    {failed && <StorageNotice feedback={{ text: data ? 'Could not refresh image jobs. Showing the last results.' : 'Could not load image jobs.', error: true }} />}
    <StorageNotice feedback={feedback} />
    {data && <div className="storage-stack" aria-busy={loading}>
      {data.jobs.length > 0 && <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" aria-label="Image job counts">
        {jobStatuses.map((status) => <div key={status}><dt className="storage-meta">{jobLabels[status]}</dt><dd className="font-semibold tabular-nums">{(data.counts[status] ?? 0).toLocaleString()}</dd></div>)}
      </dl>}
      {data.jobs.length ? <div>
        <ul className="mt-2 divide-y divide-line border-y border-line">
          {data.jobs.map((job) => <li key={job.id} className="space-y-2 py-3 [overflow-wrap:anywhere]">
            <div className="storage-row gap-y-2">
              <div className="min-w-0">
                <p className="font-semibold">{taskNames[job.task]} · {jobLabels[job.status]}</p>
                <details className="storage-meta">
                  <summary>Updated <time dateTime={job.updatedAt}>{formatDate(job.updatedAt)}</time></summary>
                  <p>Image {job.fileId} · {jobModelText(job)} · Attempts: {job.attempt}</p>
                </details>
              </div>
              <JobActionButtons job={job} disabled={loading || failed} busy={busyId === job.id} onAction={openAction} />
            </div>
            {job.status === 'failed' && <p className="storage-meta">{workerErrorText(job.errorCode)}</p>}
            {job.task === 'image.classification' && job.status === 'completed' && (job.result?.labels?.length ? <details className="storage-meta">
              <summary className="cursor-pointer font-semibold text-ink">View labels ({classificationNodeCount(job.result)})</summary>
              <ul className="mt-1 list-disc pl-5">
                {job.result.labels.map(({ label, score, children }) => <li key={label}>
                  {label} · {score.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 })}
                  {children?.length ? <ul className="mt-0.5 list-[circle] pl-5">
                    {children.map((child) => <li key={child.label}>
                      {child.label} · {child.score.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 })}
                    </li>)}
                  </ul> : null}
                </li>)}
              </ul>
              <p className="mt-1">Taxonomy v{job.taxonomyVersion ?? job.result.taxonomyVersion}</p>
            </details> : <CompactEmptyState illustration="labels" title="No labels returned" />)}
          </li>)}
        </ul>
      </div> : <CompactEmptyState illustration="jobs" title="No image jobs yet" description="Jobs appear here when you run a task or automatically process new uploads." />}
    </div>}
    {pending && <Dialog open title={`${jobActionLabels[pending.action]}?`} className="storage-dialog" onClose={closeAction}
      description={pending.action === 'cancel' ? 'A queued job will be cancelled and will not run.' : pending.action === 'deleteResult' ? 'The stored AI result will be deleted. The image itself is kept; reprocessing can create a new result.' : reprocessDescription(pending.job)}>
      <div className="storage-stack">
        <p className="storage-inset font-semibold [overflow-wrap:anywhere]">{describeJob(pending.job)}</p>
        {pending.action === 'reprocess' && <>
          <label className="storage-check items-start">
            <input type="checkbox" checked={confirmConsent} disabled={Boolean(busyId)} onChange={(event) => setConfirmConsent(event.target.checked)} />
            <span>I explicitly want to reprocess this job. Its previous result will be replaced when the new run completes.</span>
          </label>
          {pending.job.task === 'face.analysis' && <label className="storage-check items-start">
            <input type="checkbox" checked={faceConfirm} disabled={Boolean(busyId) || !confirmConsent} onChange={(event) => setFaceConfirm(event.target.checked)} />
            <span>I consent to face analysis for this reprocessing. {faceDisclosure}</span>
          </label>}
        </>}
        {pending.action === 'retry' && pending.job.task === 'face.analysis' && <label className="storage-check items-start">
            <input type="checkbox" checked={faceConfirm} disabled={Boolean(busyId)} onChange={(event) => setFaceConfirm(event.target.checked)} />
            <span>I allow face analysis on this private image preview again. {faceDisclosure}</span>
          </label>}
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={Boolean(busyId)} onClick={closeAction}>Cancel</Button>
          <Button type="button" variant={pending.action === 'deleteResult' ? 'danger' : 'default'} disabled={Boolean(busyId) || (pending.action === 'reprocess' && (!confirmConsent || (pending.job.task === 'face.analysis' && !faceConfirm))) || (pending.action === 'retry' && pending.job.task === 'face.analysis' && !faceConfirm)} onClick={() => void runPending()}>{busyId ? 'Working…' : jobActionLabels[pending.action]}</Button>
        </div>
      </div>
    </Dialog>}
  </div>
}

const views = [
  ['machine-learning', 'New uploads'], ['ml-workers', 'Workers'], ['ml-queue', 'Run tasks'],
  ['ml-jobs', 'Jobs'], ['ml-index', 'Index & people'],
] as const

export const adminSection = {
  id: 'machine-learning', label: 'Machine learning', icon: BrainCircuit,
  anchors: ['ml-people-title', 'ml-vector-title', 'ml-title', ...views.map(([id]) => id)],
}

export function AdminExtension() {
  const hash = useLocation().hash.slice(1)
  const view = hash === 'ml-people-title' || hash === 'ml-vector-title' ? 'ml-index'
    : views.find(([id]) => id === hash)?.[0] ?? 'machine-learning'
  const workers = useSnapshot(api.workers)
  const jobs = useSnapshot(api.jobs)
  const policy = useSnapshot(api.policy)
  const [runner] = useState(() => createBackfillRunner(api.backfill))
  const [vectorSettings] = useState(createVectorIndexPanelSettings)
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
    const runningTarget = runner.getSnapshot().target
    if (runningTarget && isExactTarget(runningTarget) && runningTarget.workerId === worker.id && action !== 'active') runner.pause()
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
    <h3 id="ml-title">Machine learning</h3>
    <nav aria-label="Machine learning settings" className="flex flex-wrap gap-x-1 border-b border-line text-[13px] font-semibold">
      {views.map(([id, label]) => <Link key={id} to={`#${id}`} aria-current={view === id ? 'page' : undefined}
        className={`-mb-px border-b-2 px-2 py-2 hover:text-ink ${view === id ? 'border-accent text-accent' : 'border-transparent text-dim'}`}>{label}</Link>)}
    </nav>
    {/* Preserve drafts, subscriptions and running queues across view changes. */}
    <div hidden={view !== 'machine-learning'}>
      <AutomaticPolicyPanel snapshot={policy} workers={workers.data?.workers ?? null} onSaved={jobs.reload} />
    </div>
    <div hidden={view !== 'ml-index'}>
      <VectorIndexPanel settings={vectorSettings} />
      <PeopleSettings vectorSettings={vectorSettings} />
      <div className="not-only:hidden"><CompactEmptyState illustration="indexing" title="Indexing and people grouping unavailable" description="These features are not enabled on this server." /></div>
    </div>
    <div hidden={view !== 'ml-workers'}>
    <div className="storage-stack">
      <div className="storage-row">
        <div className="storage-min"><h4 className="font-semibold">My workers</h4>{Boolean(workers.data?.workers.length) && <p className="storage-meta">Only register workers you trust.</p>}</div>
        <div className="storage-actions">
          <Button type="button" variant="outline" size="sm" disabled={workers.loading || Boolean(changing)} aria-busy={workers.loading} onClick={workers.reload}>Refresh workers</Button>
          <Button type="button" size="sm" disabled={workers.loading || workers.failed || Boolean(changing)} onClick={() => setRegister(true)}>Register worker</Button>
        </div>
      </div>
      {workers.loading && !workers.data && <LoadingRegion label="Loading your workers…"><Bone w={196} h={20} /></LoadingRegion>}
      {workers.failed && <StorageNotice feedback={{ text: workers.data ? 'Could not refresh your workers. Showing the last known statuses.' : 'Could not load your workers.', error: true }} />}
      {!revoke && <StorageNotice feedback={feedback} />}
      {workers.data && <WorkerList workers={workers.data.workers} changing={changing} disabled={workers.loading || workers.failed || Boolean(changing)} onAction={(worker, action) => {
        if (action === 'revoked') { setFeedback(null); setRevoke(worker) }
        else void changeStatus(worker, action)
      }} />}
      {workers.data?.workers.some(worker => worker.status === 'active') && <p className="storage-meta">Pausing or revoking a worker releases its jobs to other workers that can run them.</p>}
    </div>
    </div>
    <div hidden={view !== 'ml-queue'}>
      {workers.loading && !workers.data && <Skeleton variant="field" label="Loading workers…" />}
      {workers.failed && <div className="storage-row"><p role="alert">Could not load workers.</p><Button type="button" onClick={workers.reload}>Retry</Button></div>}
      {workers.data && <LibraryBackfill workers={workers.data.workers} unavailable={workers.loading || workers.failed || Boolean(changing)} runner={runner} onFinished={jobs.reload} />}
    </div>
    <div hidden={view !== 'ml-jobs'}><ImageJobsPanel snapshot={jobs} /></div>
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
