import './run-tasks.css'
import { useToast } from '@/components/ui/toast'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { Bone, Lines, LoadingRegion, Skeleton } from '@/components/ui/skeleton'
import { flushSync } from 'react-dom'
import { AlertTriangle, ArrowRight, BrainCircuit, ChevronDown, Clock3, Cloud, Image as ImageIcon, Layers, Scan, ScanFace, ScanText, Server, Tags } from 'lucide-react'
import { Link, useLocation } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { apiFetch, formatDate } from '@/lib/api'
import {
  createBackfillRunner, createMachineLearningApi, validateWorkerDraft, workerActions,
  taskNames, faceDisclosure, jobActions, jobStatusLabels, jobStatusText, delayDescription, workerErrorText,
  isPolicyDirty, policyDraft, validatePolicyDraft, isModelAgnosticTask, isExactTarget, describeGrant,
  describeJob, jobModelText, reprocessDescription, reprocessedFeedback, taskIsAvailable,
  policyPresets, registeredForTask, runChoices, CUSTOM_MODEL_PRESET,
  buildCloudConfig, cloudCredentialLabel, cloudCronPresets, cloudFieldLabel, cloudModelFields, cloudModelKey, cloudModelNotice,
  cloudProviderDescription, cloudProviderKey, cloudProviderLabel, defaultCloudCron, findCloudModel, isRetiredCloudModel,
  type AiPolicy, type Builtins, type CloudConfig, type CloudConfigInput, type CloudModel, type DraftGrant,
  type ImageJob, type Target, type ImageJobs, type ImageWorker, type WorkerAction, type WorkerDraft, type ExactModelTask,
} from './machine-learning'
import { StorageNotice, type Feedback } from '@/pages/storage-settings-ui'
import { createVectorIndexPanelSettings, VectorIndexPanel } from './vector-index-panel'
import { PeopleSettings } from './people/settings'
import { filteredHash, settingsSectionHash } from '@/pages/settings-navigation'
import { SettingsJobCounts, SettingsJobRow, SettingsRefresh } from '@/pages/settings-detail'
import type { AdminExtensionProps } from '@/admin-extension'

const api = createMachineLearningApi(apiFetch)
const emptyGrant: DraftGrant = { task: '', modelId: '', modelRevision: '' }
const emptyWorker: WorkerDraft = { name: '', grants: [emptyGrant], maxConcurrency: '1' }
const statusLabels = { pending: 'Pending enrollment', active: 'Active', paused: 'Paused', revoked: 'Revoked' }
const actionLabels = { paused: 'Pause worker', active: 'Activate worker', revoked: 'Revoke worker' }
const jobActionLabels = { retry: 'Retry job', cancel: 'Cancel job', reprocess: 'Reprocess job', deleteResult: 'Delete result' } as const
type JobActionKey = keyof typeof jobActionLabels

const taskDetails = {
  'image.classification': [Tags, 'Label images by category'],
  'image.object_detection': [Scan, 'Locate objects in an image'],
  'image.ocr': [ScanText, 'Read text in images'],
  'image.caption': [ImageIcon, 'Write a short description'],
  'image.embedding': [Layers, 'Create vectors for similarity search'],
  'face.analysis': [ScanFace, 'Locate faces and create biometric vectors'],
} as const

/** Shared lifecycle buttons for queued/completed/terminal jobs; reprocess and face consent are explicit. */
const animationNotice = 'Animated GIF and WebP support all image tasks. Workers automatically receive up to four selected frames per task, or one representative frame for captions.'
const videoNotice = 'Workers analyze sampled video frames for faces only. Biometric embeddings are stored for future People grouping.'

function JobActionButtons({ job, disabled, busy, onAction, videoEnabled }: {
  videoEnabled: boolean
  job: ImageJob
  disabled: boolean
  busy: boolean
  onAction: (job: ImageJob, action: JobActionKey) => void
}) {
  const actions = jobActions(job.status).filter(action => !job.isVideo || (videoEnabled && job.task === 'face.analysis') || action === 'cancel' || action === 'deleteResult')
  if (!actions.length) return null
  return <div className="storage-actions">
    {actions.map((action) => <Button key={action} type="button" size="sm" variant={action === 'deleteResult' ? 'danger' : 'outline'}
      aria-label={`${jobActionLabels[action]}: ${taskNames[job.task]} job`} disabled={disabled || busy}
      onClick={() => onAction(job, action)}>{busy ? 'Working…' : jobActionLabels[action]}</Button>)}
  </div>
}

function BuiltinBadge() {
  return <span className="inline-block rounded-[5px] border border-line bg-selected px-1.5 text-[11px] font-semibold text-accent">Built-in</span>
}

function RegisteredWorkers({ task, workers, builtins }: { task: AiPolicy['tasks'][number]['task']; workers: ImageWorker[]; builtins: Builtins | null }) {
  const registered = registeredForTask(task, workers)
  const count = registered.length
  return <details className="group ml-9 mr-3 mb-3 text-xs">
    <summary className="flex w-fit cursor-pointer items-center gap-1 font-medium text-accent list-none">
      <ChevronDown size={14} aria-hidden="true" className="-rotate-90 group-open:rotate-0" />
      {count} {count === 1 ? 'worker' : 'workers'} registered
    </summary>
    <ul className="mt-2 space-y-2 border-l border-line pl-3 text-dim">
      {count === 0 && <li>Enable a built-in worker or register an external worker in Workers.</li>}
      {registered.map(worker => {
        const local = builtins?.local.find(b => b.workerId === worker.id)
        return <li key={worker.id} className="break-words">
          <div className="flex flex-wrap items-center gap-2"><span className="font-medium text-ink">{worker.name}</span>
            {local && <BuiltinBadge />}
            {worker.status === 'paused' ? 'Paused' : worker.status === 'active' ? ((local?.online ?? worker.online) ? 'Online' : 'Offline') : statusLabels[worker.status]}
          </div>
          {worker.grants.filter(g => g.task === task).map(g => <div key={`${g.modelId}:${g.modelRevision}`} className="mt-0.5 [overflow-wrap:anywhere]">{g.modelId} · {g.modelRevision}</div>)}
        </li>
      })}
    </ul>
  </details>
}

/** Automatic processing policy (Phase 2 B). All six tasks may stay blank and disabled. Any-model tasks need no model here and match workers by task only; Image embedding and Face analysis stay exact. */
function AutomaticPolicyPanel({ snapshot, workers, builtins, onSaved }: { builtins: Builtins | null; snapshot: ReturnType<typeof useSnapshot<AiPolicy>>; workers: ImageWorker[] | null; onSaved: () => void }) {
  const { notify, toast } = useToast()
  const { data, loading, failed, reload } = snapshot
  const [draft, setDraft] = useState<AiPolicy | null>(null)
  const [custom, setCustom] = useState<Record<string, boolean>>({})
  const [expandedModel, setExpandedModel] = useState<ExactModelTask | null>(null)
  const [inspectedModels, setInspectedModels] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const dirty = Boolean(data && draft && isPolicyDirty(draft, data))
  const withdrawing = data?.consent && draft && (!draft.consent || (data.faceConsent && !draft.faceConsent)
    || (data.videoFaceConsent && !draft.videoFaceConsent)
    || data.tasks.some(saved => saved.enabled && draft.tasks.some(row => row.task === saved.task && !row.enabled)))
  const disabled = Boolean(saving || loading || failed || !data)
  const enabledCount = draft?.tasks.filter((row) => row.enabled && (row.task !== 'face.analysis' || draft.faceConsent)).length ?? 0

  useEffect(() => {
    if (data && (!draft || (data.videoFaceEnabled === true) !== draft.videoFaceEnabled)) setDraft(policyDraft(data))
  }, [data, draft])

  function updateTask(task: AiPolicy['tasks'][number]['task'], fields: Partial<AiPolicy['tasks'][number]>) {
    setFeedback(null)
    setDraft((previous) => previous ? {
      ...previous,
      faceConsent: task === 'face.analysis' && fields.enabled === false ? false : previous.faceConsent,
      videoFaceConsent: task === 'face.analysis' && fields.enabled === false ? false : previous.videoFaceConsent,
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
      setCustom({})
      setInspectedModels({})
      setDraft(policyDraft(saved))
      notify('Automatic processing saved.')
      onSaved()
    } catch {
      setFeedback({ text: 'Could not confirm the change. Reload to verify your saved settings.', error: true })
    } finally { setSaving(false) }
  }

  function resetDraft() {
    if (saving || !data) return
    setCustom({})
    setInspectedModels({})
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
          <input type="checkbox" checked={draft.consent} onChange={(event) => { setFeedback(null); setDraft({ ...draft, consent: event.target.checked, faceConsent: false, videoFaceConsent: false }) }} />
          <span>I allow automatic image processing for new uploads. <span className="storage-meta block">{animationNotice}</span></span>
        </label>
        {[{ group: 'Worker-selected models', anyModel: true }, { group: 'Specific model required', anyModel: false }].map(({ group, anyModel }) => <div key={group}>
          <h5 className="storage-meta mb-1 font-semibold">{group}</h5>
          <ul className={anyModel ? 'ai-policy-list ai-policy-grid' : 'ai-policy-list'}>
          {draft.tasks.filter(row => isModelAgnosticTask(row.task) === anyModel).map((row) => {
            const face = row.task === 'face.analysis'
            const exactTask = row.task as ExactModelTask
            const [Icon, description] = taskDetails[row.task]
            const localModel = builtins?.local.find(worker => worker.task === row.task)
            const presets = anyModel ? [] : policyPresets(row.task as ExactModelTask, builtins?.local)
            const preset = custom[row.task] ? undefined : presets.find(p => p.modelId === row.modelId.trim() && p.modelRevision === row.modelRevision.trim())
            const selectedPreset = preset?.value ?? (custom[row.task] || row.modelId || row.modelRevision ? CUSTOM_MODEL_PRESET : '')
            const modelName = preset?.label || (row.modelId.trim() ? `${row.modelId.trim()}${row.modelRevision.trim() ? ` · ${row.modelRevision.trim()}` : ''}` : 'No model selected')
            const modelEditable = draft.consent && row.enabled
            const shownValue = modelEditable ? selectedPreset : (inspectedModels[row.task] ?? selectedPreset)
            const shownPreset = modelEditable ? preset : presets.find(item => item.value === shownValue)
            const inspecting = !modelEditable && inspectedModels[row.task] !== undefined
            const shownModelId = inspecting && shownPreset ? shownPreset.modelId : row.modelId
            const shownRevision = inspecting && shownPreset ? shownPreset.modelRevision : row.modelRevision
            const modelId = `ml-model-${row.task.replaceAll('.', '-')}`
            const availability = workers === null ? null : taskIsAvailable(row.task, workers, row.modelId, row.modelRevision)
            const status = face && !draft.faceConsent ? 'Awaiting consent'
              : !anyModel && (!row.modelId || !row.modelRevision) ? 'Enter model details'
              : availability === false ? 'Waiting for a worker' : null
            return <li key={row.task} className="min-w-0 border-b border-line">
              <label className="policy-row ai-task-row cursor-pointer" title={description}>
                <Icon size={17} aria-hidden="true" className={row.enabled ? 'shrink-0 text-accent' : 'shrink-0 text-dim'} />
                <span className="min-w-0">
                  <span className="block font-medium">{taskNames[row.task]}</span>
                  <span className="storage-meta block">{anyModel ? (localModel ? `Built-in: ${localModel.modelName || localModel.modelId || 'Model not reported'}` : 'Model selected by the worker') : description}</span>
                  {draft.consent && row.enabled && status && <span className="block text-xs text-accent">{status}</span>}
                </span>
                <input type="checkbox" role="switch" className="policy-switch" aria-label={taskNames[row.task]} checked={row.enabled} disabled={!draft.consent} onChange={(event) => {
                  setInspectedModels(previous => { const next = { ...previous }; delete next[row.task]; return next })
                  updateTask(row.task, { enabled: event.target.checked })
                }} />
              </label>
              {!anyModel && <div className="storage-stack px-3 pb-3 sm:pl-9">
                <button type="button" className="flex w-fit items-start gap-1 text-left text-accent text-[13px] font-medium"
                  aria-expanded={expandedModel === exactTask} aria-controls={modelId}
                  onClick={() => setExpandedModel(previous => previous === exactTask ? null : exactTask)}>
                  <ChevronDown size={15} aria-hidden="true" className={expandedModel === exactTask ? 'shrink-0' : 'shrink-0 -rotate-90'} />
                  <span>Advanced model settings · {modelName}</span>
                </button>
                <div id={modelId} hidden={expandedModel !== exactTask}>
                  <div className="storage-stack mt-3">
                    <label className="storage-field">
                      <span className="flex items-center gap-2">{modelEditable ? 'Model preset' : 'Inspect model preset'} {shownPreset?.builtin && <BuiltinBadge />}</span>
                      <select value={shownValue} onChange={event => {
                        const value = event.target.value
                        if (!modelEditable) { setInspectedModels(previous => ({ ...previous, [row.task]: value })); return }
                        setCustom(previous => ({ ...previous, [row.task]: value === CUSTOM_MODEL_PRESET }))
                        const chosen = presets.find(p => p.value === value)
                        if (chosen) updateTask(row.task, { modelId: chosen.modelId, modelRevision: chosen.modelRevision })
                        else if (!value) updateTask(row.task, { modelId: '', modelRevision: '' })
                        else setFeedback(null)
                      }}>
                        <option value="">Choose a preset…</option>
                        {presets.some(p => p.builtin) && <optgroup label="On this server">
                          {presets.filter(p => p.builtin).map(p => <option key={p.value} value={p.value} data-builtin="true">{p.label}</option>)}
                        </optgroup>}
                        <optgroup label="Other models">
                          {presets.filter(p => !p.builtin).map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
                        </optgroup>
                        <option value={CUSTOM_MODEL_PRESET}>Custom…</option>
                      </select>
                      {shownPreset
                        ? <span className="storage-meta">{shownPreset.meta}{shownPreset.note ? ` — ${shownPreset.note}` : ''}</span>
                        : shownValue === CUSTOM_MODEL_PRESET
                          ? <span className="storage-meta">Custom model — type the exact ID and revision your worker uses.</span> : null}
                    </label>
                    <div className="storage-columns">
                      <label className="storage-field">Default model ID<Input readOnly={!modelEditable || preset?.builtin} className="read-only:bg-inset" maxLength={96} autoCapitalize="off" spellCheck={false} value={shownModelId} onChange={(event) => updateTask(row.task, { modelId: event.target.value })} /></label>
                      <label className="storage-field">Default model revision<Input readOnly={!modelEditable || preset?.builtin} className="read-only:bg-inset" maxLength={96} autoCapitalize="off" spellCheck={false} value={shownRevision} onChange={(event) => updateTask(row.task, { modelRevision: event.target.value })} /></label>
                    </div>
                    {!modelEditable && <p className="storage-meta">{draft.consent ? 'Preview only; enable this task to change its saved model.' : 'Preview only; allow automatic processing and enable this task to change its saved model.'}</p>}
                  </div>
                </div>
                {shownPreset?.warn && <p className="storage-notice" role="status"><span>{shownPreset.warn}</span></p>}
                {face && draft.consent && row.enabled && <label className="storage-check">
                  <input type="checkbox" checked={draft.faceConsent} onChange={(event) => { setFeedback(null); setDraft({ ...draft, faceConsent: event.target.checked, videoFaceConsent: false }) }} />
                  <span>I consent to automatic face analysis for new uploads. <span className="storage-meta block">{faceDisclosure}</span></span>
                </label>}
                {face && draft.consent && row.enabled && data?.videoFaceEnabled && <label className="storage-check">
                  <input type="checkbox" disabled={!draft.faceConsent} checked={draft.videoFaceConsent} onChange={event => setDraft({ ...draft, videoFaceConsent: event.target.checked })} />
                  <span>I also allow face analysis on new video uploads. <span className="storage-meta block">{videoNotice}</span></span>
                </label>}
              </div>}
            </li>
          })}
          </ul>
          {anyModel && <details className="mt-3 text-[13px]"><summary className="cursor-pointer font-medium text-accent">Task details &amp; worker availability</summary>
            {draft.tasks.filter(row => isModelAgnosticTask(row.task)).map(row => <div key={row.task} className="mt-3"><strong>{taskNames[row.task]}</strong><p className="storage-meta">{taskDetails[row.task][1]}</p>{row.enabled && workers && <RegisteredWorkers task={row.task} workers={workers} builtins={builtins} />}</div>)}
          </details>}
        </div>)}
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
        <p className="font-semibold">{worker.name} <span className="storage-meta font-normal">· {worker.status === 'active' ? (worker.online ? 'Online' : 'Offline') : statusLabels[worker.status]}</span></p>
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

function TryFile({ target, video, onClose, onFinished }: { target: Target; video: boolean; onClose: () => void; onFinished: () => void }) {
  const kind = video ? 'video' : 'image'
  const { data, loading, failed } = useSnapshot(video ? api.recentVideos : api.recentImages)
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
      const { queued } = await api.enqueueImage({ ...target, faceConsent: faceConsent || undefined, videoFaceConsent: video && faceConsent || undefined }, fileId)
      setFeedback({ text: queued ? `One ${kind} queued. Refresh jobs to check its status.` : 'No new job. This file may already have a job or may no longer be available.' })
      onFinished()
    } catch {
      setFeedback({ text: 'Could not confirm queueing. Check the jobs list before retrying.', error: true })
    } finally { setSaving(false) }
  }
  return <Dialog open title={`Try one ${kind}`} className="storage-dialog" onClose={() => { if (!saving) onClose() }}
    description={isExactTarget(target)
      ? `Workers matching ${describeGrant(target.grant)} can receive a private preview up to ${['face.analysis', 'image.ocr'].includes(target.grant.task) ? 1536 : 384} px.`
      : `Any active worker with this task can receive a private preview up to ${['face.analysis', 'image.ocr'].includes(target.grant.task) ? 1536 : 384} px.`}>
    <div className="storage-stack">
      <p className="storage-meta">{video ? videoNotice : animationNotice}</p>
      {loading ? <Skeleton variant="field" label={`Loading recent ${kind}s…`} /> : failed ? <p role="alert">Could not load Gallery.</p> : !data?.files.length
        ? <CompactEmptyState illustration="gallery" title={`No ${kind}s available`} description="Upload a file to try this task." /> : <label className="storage-field">Recent Gallery {kind}
          <select value={fileId} disabled={saving || Boolean(feedback)} onChange={event => { setFileId(event.target.value); setFaceConsent(false) }}>
            <option value="">Choose one {kind}</option>
            {data.files.map(file => <option key={file.id} value={file.id}>{file.name} · {formatDate(file.galleryAt)} · {file.id.slice(0, 8)}</option>)}
          </select>
        </label>}
      {Boolean(data?.files.length) && task === 'face.analysis' && !feedback && <label className="storage-check">
        <input type="checkbox" disabled={!fileId || saving} checked={faceConsent} onChange={event => setFaceConsent(event.target.checked)} />
        I allow biometric face analysis on this {kind}. {faceDisclosure}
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

const nativeBadges = typeof CSS !== 'undefined' && CSS.supports('appearance: base-select') && CSS.supports('selector(::picker(select))')

function LibraryBackfill({ workers, runner, unavailable, onFinished, policy, builtins }: {
  policy: AiPolicy | null
  builtins: Builtins
  workers: ImageWorker[]
  runner: BackfillRunner
  unavailable: boolean
  onFinished: () => void
}) {
  const progress = useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot)
  const { hash } = useLocation()
  const [open, setOpen] = useState(hash === '#ml-queue')
  const [selection, setSelection] = useState('')
  const [consent, setConsent] = useState(false)
  const [faceConsent, setFaceConsent] = useState(false)
  const [videoConsent, setVideoConsent] = useState(false)
  const [trial, setTrial] = useState<'image' | 'video' | null>(null)
  const choices = runChoices(workers, policy, builtins)
  const selected = choices.find(choice => choice.task === selection)
  const current = selected?.target
  const signature = JSON.stringify(current)
  useEffect(() => {
    setConsent(false)
    setFaceConsent(false)
    setTrial(null)
    setVideoConsent(false)
  }, [signature, selected?.detail, policy?.videoFaceEnabled])
  const target = progress.target ?? current
  const sameTarget = !progress.target || !current || describeGrant(progress.target.grant) === describeGrant(current.grant)
  const canRun = Boolean(current && sameTarget) && !unavailable
  const face = target?.grant.task === 'face.analysis'
  const videoEnabled = face && policy?.videoFaceEnabled === true && !unavailable
  const includesVideos = progress.target && isExactTarget(progress.target) && progress.target.videoFaceConsent
  const confirmed = consent && (!face || faceConsent) && (!includesVideos || (videoEnabled && videoConsent))
  const inProgress = progress.phase === 'running' || progress.phase === 'pausing'

  useEffect(() => {
    if (hash === '#ml-queue') {
      setOpen(true)
      document.getElementById('ml-backfill-title')?.focus()
    }
  }, [hash])
  useEffect(() => { if (progress.phase !== 'idle') setOpen(true) }, [progress.phase])

  useEffect(() => {
    window.addEventListener('pagehide', runner.pause)
    return () => { window.removeEventListener('pagehide', runner.pause); runner.cancel() }
  }, [runner])
  useEffect(() => {
    if (inProgress && (!current || !sameTarget || (includesVideos && !videoEnabled))) runner.pause()
  }, [inProgress, runner, current, sameTarget, includesVideos, videoEnabled])

  function clearConsent() { setConsent(false); setFaceConsent(false); setVideoConsent(false) }
  function queue() {
    if (!current || !canRun || !confirmed) return
    const queuedTarget: Target = isExactTarget(current)
      ? { ...current, faceConsent: faceConsent || undefined, videoFaceConsent: videoEnabled && videoConsent || undefined }
      : current
    clearConsent()
    void runner.run(progress.target ?? queuedTarget, confirmed).then(onFinished)
  }

  return <div id="ml-queue" className="storage-stack" aria-labelledby="ml-backfill-title">
    <div className="storage-row">
      <div><h4 id="ml-backfill-title" tabIndex={-1} className="font-semibold">Existing library</h4><p className="storage-meta">Run image tasks on existing files.</p></div>
      <Button type="button" size="sm" variant="outline" aria-expanded={open} aria-controls="ml-backfill-content" onClick={() => setOpen(value => !value)}>Run tasks</Button>
    </div>
    <div id="ml-backfill-content" hidden={!open}>
      <div className="storage-stack">
        {target && <p className="storage-meta" id="ml-backfill-scope">Workers receive private previews, never originals. {animationNotice}</p>}
        <label className="storage-field">Image task
          <select className="ml-run-select" value={selection} disabled={unavailable || Boolean(progress.target)} onChange={event => { setSelection(event.target.value); clearConsent() }}>
            <option value="">Choose a task</option>
            {choices.map(choice => <option key={choice.task} value={choice.task} disabled={!choice.target}
              data-worker-badge={choice.badge} aria-label={`${taskNames[choice.task]} — ${choice.badge}`}>{nativeBadges ? taskNames[choice.task] : `${taskNames[choice.task]} — ${choice.badge}`}</option>)}
          </select>
        </label>
        {selected && <p className="storage-meta" role="status">{selected.badge}{selected.detail && ` · ${selected.detail}`}</p>}
        {!sameTarget && <p role="alert">The saved model changed. Clear scan progress before choosing a new task.</p>}
        {choices.some(c => !c.target && !isModelAgnosticTask(c.task)) && <p className="storage-meta">Image embedding and face analysis need an online worker matching the model ID and revision saved in New uploads.</p>}
        {!progress.target && <div className="storage-actions">
          <Button type="button" variant="outline" disabled={!canRun} onClick={() => { clearConsent(); setTrial('image') }}>Try one image</Button>
          {videoEnabled && <Button type="button" variant="outline" disabled={!canRun} onClick={() => { clearConsent(); setTrial('video') }}>Try one video</Button>}
        </div>}
        {trial && current && (trial === 'image' || videoEnabled) && <TryFile key={trial} video={trial === 'video'} target={current} onClose={() => setTrial(null)} onFinished={onFinished} />}
        {target && progress.phase !== 'complete' && !inProgress && <>
          <label className="storage-check items-start">
            <input type="checkbox" checked={consent && canRun} disabled={!canRun} aria-describedby="ml-backfill-scope" onChange={event => setConsent(event.target.checked)} />
            <span>I allow {describeGrant(target.grant)} on previews of all eligible images in my library.</span>
          </label>
          {face && <label className="storage-check">
            <input type="checkbox" disabled={!canRun} checked={faceConsent && canRun} onChange={event => setFaceConsent(event.target.checked)} />
            I consent to biometric processing for the entire library. {faceDisclosure}
          </label>}
          {videoEnabled && (!progress.target || includesVideos) && <label className="storage-check">
            <input type="checkbox" disabled={!canRun} checked={videoConsent} onChange={event => setVideoConsent(event.target.checked)} />
            I also allow face analysis on all eligible videos in my library. {videoNotice}
          </label>}
        </>}
        {target && <div className="storage-actions">
          {inProgress ? <Button type="button" variant="outline" disabled={progress.phase === 'pausing'} onClick={runner.pause}>{progress.phase === 'pausing' ? 'Pausing…' : 'Pause queueing'}</Button>
            : progress.phase !== 'complete' && <Button type="button" onClick={queue} disabled={!canRun || !confirmed}>{progress.target ? 'Resume queueing' : 'Queue my library'}</Button>}
          {progress.target && !inProgress && <Button type="button" variant="ghost" onClick={() => { clearConsent(); runner.reset() }}>Clear scan progress</Button>}
        </div>}
      </div>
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

const aiJobStatusFilterValues = ['queued', 'leased', 'completed', 'failed', 'cancelled', 'deleted'] as const
type AiJobStatusFilter = '' | (typeof aiJobStatusFilterValues)[number]

function ImageJobsPanel({ snapshot, videoEnabled }: { snapshot: ReturnType<typeof useSnapshot<ImageJobs>>; videoEnabled: boolean }) {
  const { data, loading, failed, reload } = snapshot
  const [statusFilter, setStatusFilter] = useState<AiJobStatusFilter>('')
  const jobs = data ? (statusFilter ? data.jobs.filter(job => job.status === statusFilter) : data.jobs) : []
  const [busyId, setBusyId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [pending, setPending] = useState<{ job: ImageJobs['jobs'][number]; action: JobActionKey } | null>(null)
  const [confirmConsent, setConfirmConsent] = useState(false)
  const [faceConfirm, setFaceConfirm] = useState(false)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!data?.jobs.some(job => job.delay)) return
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [data])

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
    if (action === 'retry' || action === 'reprocess') {
      if (job.isVideo && (!videoEnabled || job.task !== 'face.analysis')) return
      if (job.task === 'face.analysis' && !faceConfirm) return
    }
    setBusyId(job.id)
    setFeedback(null)
    try {
      if (action === 'retry') {
        await api.retry(job.id, job.task === 'face.analysis' ? true : undefined, job.isVideo || undefined)
        setFeedback({ text: 'Job queued for retry.' })
      } else if (action === 'cancel') {
        await api.cancelJob(job.id)
        setFeedback({ text: 'Queued job cancelled. It will not be processed.' })
      } else if (action === 'reprocess') {
        await api.reprocess(job.id, { consent: true, faceConsent: job.task === 'face.analysis' ? true : undefined, videoFaceConsent: job.isVideo || undefined })
        setFeedback({ text: reprocessedFeedback(job) })
      } else {
        await api.deleteResult(job.id)
        setFeedback({ text: 'AI result deleted. The file itself was kept.' })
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
    <SettingsRefresh scope="jobs-ai" disabled={loading} busy={loading} onClick={reload} />
    <div className="storage-row">
      <h4 className="font-semibold">Recent jobs</h4>
      <label className="storage-field"><span className="sr-only">Status</span>
        <select value={statusFilter} disabled={loading} onChange={event => setStatusFilter(event.target.value as AiJobStatusFilter)}>
          <option value="">All statuses</option>
          {aiJobStatusFilterValues.map(status => <option key={status} value={status}>{jobStatusLabels[status]}</option>)}
        </select>
      </label>
    </div>
    {loading && !data && <LoadingRegion className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" label="Loading AI jobs…">
      {jobStatuses.map(status => <Lines key={status} />)}
    </LoadingRegion>}
    {failed && <StorageNotice feedback={{ text: data ? 'Could not refresh AI jobs. Showing the last results.' : 'Could not load AI jobs.', error: true }} />}
    <StorageNotice feedback={feedback} />
    {data && <div className="storage-stack" aria-busy={loading}>
      {data.jobs.length > 0 && <SettingsJobCounts><dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" aria-label="AI job counts">
        {jobStatuses.map((status) => <div key={status}><dt className="storage-meta">{status === 'queued' ? 'Queued (includes delayed)' : jobLabels[status]}</dt><dd className="font-semibold tabular-nums">{(data.counts[status] ?? 0).toLocaleString()}</dd></div>)}
      </dl></SettingsJobCounts>}
      {jobs.length ? <ul aria-label="Recent AI jobs">
        {jobs.map((job) => <SettingsJobRow key={job.id} fileId={job.fileId} file={job.isVideo ? 'Video' : 'Image'} task={taskNames[job.task]} status={jobStatusText(job, now)} tone={job.status}
          note={delayDescription(job, now) || (job.status === 'failed' ? workerErrorText(job.errorCode) : undefined)}>
          <p className="storage-meta">{job.isVideo ? 'Video' : 'Image'} ID {job.fileId} · Updated <time dateTime={job.updatedAt}>{formatDate(job.updatedAt)}</time> · {jobModelText(job)} · Attempts: {job.attempt}</p>
          <JobActionButtons job={job} videoEnabled={videoEnabled} disabled={loading || failed} busy={busyId === job.id} onAction={openAction} />
        </SettingsJobRow>)}
      </ul> : <CompactEmptyState illustration="jobs" title={statusFilter ? 'No recent jobs with this status' : 'No AI jobs yet'} description={statusFilter ? 'Try another status or refresh.' : 'Jobs appear here when you run a task or automatically process new uploads.'} />}
    </div>}
    {pending && <Dialog open title={`${jobActionLabels[pending.action]}?`} className="storage-dialog" onClose={closeAction}
      description={pending.action === 'cancel' ? 'A queued job will be cancelled and will not run.' : pending.action === 'deleteResult' ? 'The stored AI result will be deleted. The file itself is kept; reprocessing can create a new result.' : reprocessDescription(pending.job)}>
      <div className="storage-stack">
        <p className="storage-inset font-semibold [overflow-wrap:anywhere]">{describeJob(pending.job)} · File {pending.job.fileId}</p>
        {!pending.job.isVideo && (pending.action === 'retry' || pending.action === 'reprocess') && <p className="storage-meta">{animationNotice}</p>}
        {pending.action === 'reprocess' && <>
          <label className="storage-check items-start">
            <input type="checkbox" checked={confirmConsent} disabled={Boolean(busyId)} onChange={(event) => setConfirmConsent(event.target.checked)} />
            <span>I explicitly want to reprocess this job. Its previous result will be replaced when the new run completes.</span>
          </label>
          {pending.job.task === 'face.analysis' && <label className="storage-check items-start">
            <input type="checkbox" checked={faceConfirm} disabled={Boolean(busyId) || !confirmConsent} onChange={(event) => setFaceConfirm(event.target.checked)} />
            <span>I consent to face analysis for this reprocessing. {pending.job.isVideo && videoNotice} {faceDisclosure}</span>
          </label>}
        </>}
        {pending.action === 'retry' && pending.job.task === 'face.analysis' && <label className="storage-check items-start">
            <input type="checkbox" checked={faceConfirm} disabled={Boolean(busyId)} onChange={(event) => setFaceConfirm(event.target.checked)} />
            <span>I allow face analysis on this {pending.job.isVideo ? 'video' : 'private image preview'} again. {pending.job.isVideo && videoNotice} {faceDisclosure}</span>
          </label>}
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={Boolean(busyId)} onClick={closeAction}>Cancel</Button>
          <Button type="button" variant={pending.action === 'deleteResult' ? 'danger' : 'default'} disabled={Boolean(busyId) || (pending.action === 'reprocess' && (!confirmConsent || (pending.job.task === 'face.analysis' && !faceConfirm))) || (pending.action === 'retry' && pending.job.task === 'face.analysis' && !faceConfirm)} onClick={() => void runPending()}>{busyId ? 'Working…' : jobActionLabels[pending.action]}</Button>
        </div>
      </div>
    </Dialog>}
  </div>
}


const builtinTaskOrder = ['image.classification', 'image.embedding', 'image.object_detection', 'image.ocr', 'image.caption', 'face.analysis'] as const
const builtinTaskLabels: Record<string, string> = {
  'image.classification': 'Image classification',
  'image.ocr': 'Text recognition (OCR)',
  'image.caption': 'Image caption',
  'image.object_detection': 'Object detection',
  'image.embedding': 'Image embedding',
  'face.analysis': 'Face analysis',
}
const builtinTaskIcons = {
  'image.classification': Tags,
  'image.ocr': ScanText,
  'image.caption': ImageIcon,
  'image.object_detection': Scan,
  'image.embedding': Layers,
  'face.analysis': ScanFace,
} as const
const compactSelect = 'rounded-[9px] border border-line bg-surface text-ink px-2 h-9 text-[13px] font-medium max-w-full'

function builtinTaskLabel(task: string) {
  return builtinTaskLabels[task] ?? taskNames[task as keyof typeof taskNames] ?? task
}

function cloudFieldsFor(model: CloudModel | undefined, cloud: CloudConfig | null): Record<string, string> {
  const fields: Record<string, string> = {}
  if (!model) return fields
  const sameProvider = Boolean(cloud && cloudProviderKey(cloud.provider) === cloudProviderKey(model.provider))
  const savedModel = Boolean(sameProvider && cloud && (cloud.modelId === model.modelId || cloudModelFields(model).includes('modelId')))
  for (const field of cloudModelFields(model)) {
    if (!savedModel || !cloud) { fields[field] = ''; continue }
    if (field === 'baseUrl') fields[field] = cloud.baseUrl ?? ''
    else if (field === 'accountId') fields[field] = cloud.accountId ?? ''
    else if (field === 'modelName') fields[field] = cloud.modelName ?? ''
    else if (field === 'modelId') fields[field] = cloud.modelId ?? ''
    else fields[field] = ''
  }
  return fields
}

function initialCloudForm(models: CloudModel[], cloud: CloudConfig | null) {
  const configured = cloud ? findCloudModel(models, cloud.provider, cloud.modelId) : undefined
  const template = configured
    ?? (cloud ? models.find(model => cloudProviderKey(model.provider) === cloudProviderKey(cloud.provider) && cloudModelFields(model).includes('modelId')) : undefined)
    ?? (cloud ? undefined : models[0])
  return {
    selection: template ? cloudModelKey(template) : '',
    apiKey: '',
    fields: cloudFieldsFor(template, cloud),
    cron: cloud?.cron || defaultCloudCron,
  }
}

function cloudFieldPlaceholder(field: string, provider: string) {
  switch (field) {
    case 'baseUrl': return 'https://api.example.com'
    case 'modelId': return 'vision-v1'
    case 'modelName': return 'My classifier'
    case 'accountId': return cloudProviderKey(provider) === 'cloudflare' ? 'Cloudflare Account ID' : 'Account ID'
    default: return ''
  }
}

function CloudDecisionPanel({ models, cloud, disabled, saving, deleting, onSave, onDelete }: {
  models: CloudModel[]
  cloud: CloudConfig | null
  disabled: boolean
  saving: boolean
  deleting: boolean
  onSave: (input: CloudConfigInput) => Promise<boolean>
  onDelete: () => Promise<boolean>
}) {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState(() => initialCloudForm(models, cloud))
  const [error, setError] = useState('')
  const cloudSignature = cloud ? JSON.stringify([cloud.provider, cloud.modelId, cloud.modelName ?? '', cloud.baseUrl ?? '', cloud.accountId ?? '', cloud.cron]) : ''
  const catalogSignature = models.map(cloudModelKey).join('|')
  useEffect(() => {
    // Reset from the saved config only when the cloud schedule or catalog changes; local refreshes keep drafts.
    setForm(initialCloudForm(models, cloud))
    setError('')
  }, [cloudSignature, catalogSignature])

  const selectedModel = models.find(model => cloudModelKey(model) === form.selection)
  const provider = selectedModel?.provider ?? cloud?.provider ?? ''
  const credential = cloudCredentialLabel(provider)
  const requiredFields = cloudModelFields(selectedModel)
  const orderedFields = requiredFields.includes('baseUrl') ? ['baseUrl', ...requiredFields.filter(field => field !== 'baseUrl')] : [...requiredFields]
  const retired = isRetiredCloudModel(selectedModel)
  const notice = selectedModel ? cloudModelNotice(selectedModel) : undefined
  const configuredModel = cloud ? findCloudModel(models, cloud.provider, cloud.modelId) : undefined
  const summaryName = cloud ? (cloud.modelName || configuredModel?.modelName || cloud.modelId) : 'Image classification'
  const customDestination = Boolean(selectedModel && (requiredFields.includes('baseUrl') || cloudProviderKey(selectedModel.provider) === 'custom'))
  const destination = customDestination
    ? (form.fields.baseUrl?.trim() || 'this custom endpoint')
    : cloudProviderLabel(provider || cloud?.provider || 'the selected provider')

  const groups = new Map<string, { label: string; items: CloudModel[] }>()
  for (const model of models) {
    const key = cloudProviderKey(model.provider)
    const existing = groups.get(key)
    if (existing) existing.items.push(model)
    else groups.set(key, { label: cloudProviderLabel(model.provider), items: [model] })
  }

  function updateField(field: string, value: string) {
    setError('')
    setForm(previous => ({ ...previous, fields: { ...previous.fields, [field]: value } }))
  }

  function selectModel(selection: string) {
    setError('')
    const model = models.find(candidate => cloudModelKey(candidate) === selection)
    setForm(previous => ({ ...previous, selection, apiKey: '', fields: cloudFieldsFor(model, cloud) }))
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (disabled || saving || deleting) return
    const payload = buildCloudConfig(selectedModel, { apiKey: form.apiKey, cron: form.cron, fields: form.fields })
    if (typeof payload === 'string') { setError(payload); return }
    setError('')
    const ok = await onSave(payload)
    if (ok) {
      setForm(previous => ({ ...previous, apiKey: '' }))
      setOpen(false)
    }
  }

  async function disable() {
    if (disabled || saving || deleting || !cloud) return
    setError('')
    const ok = await onDelete()
    if (ok) {
      setForm(previous => ({ ...previous, apiKey: '' }))
      setOpen(false)
    }
  }

  function toggleOpen() {
    if (open) setForm(previous => ({ ...previous, apiKey: '' }))
    setOpen(value => !value)
  }

  return <div className="border-b border-line">
    <button type="button" aria-expanded={open} onClick={toggleOpen} className="flex items-center gap-3 py-3 w-full text-left cursor-pointer">
      <Cloud size={18} aria-hidden="true" className="shrink-0 text-accent" />
      <span className="grow font-medium">Cloud models &amp; schedule
        <span className="block text-xs text-dim font-normal">{cloud ? `${summaryName} · ${cloud.cron} UTC` : 'Not configured'}</span>
      </span>
      <span className="text-xs text-dim shrink-0">{cloud ? 'Scheduled' : 'Off'}</span>
      <ChevronDown size={17} aria-hidden="true" className={'shrink-0 transition-transform ' + (open ? 'rotate-180' : '')} />
    </button>
    {open && <form className="pb-4 text-[13px] space-y-3" onSubmit={submit} autoComplete="off">
      <p className="text-dim">When enabled, this schedule replaces local classification for up to 100 queued images per run. Other tasks and upload permissions stay unchanged.</p>
      {cloud && <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-dim">
        <span>Provider: {cloudProviderLabel(cloud.provider)}</span>
        <span>Schedule: <code>{cloud.cron}</code></span>
        <span>Last run: {cloud.lastRun ? <time dateTime={cloud.lastRun}>{formatDate(cloud.lastRun)}</time> : 'Not yet'}</span>
      </div>}
      {cloud?.error && <StorageNotice feedback={{ text: cloud.error, error: true }} />}
      {models.length === 0 ? <p role="status" className="text-dim">No cloud decision models are available on this server.</p> : <>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 min-w-0 font-medium">Decision model
            <select className={compactSelect + ' w-full'} value={form.selection} disabled={disabled} onChange={event => selectModel(event.target.value)}>
              {!form.selection && <option value="" disabled>Choose a model</option>}
              {[...groups.values()].map(group => <optgroup key={group.label} label={group.label}>
                {group.items.map(model => <option key={cloudModelKey(model)} value={cloudModelKey(model)}>
                  {model.modelName}
                </option>)}
              </optgroup>)}
            </select>
          </label>
          <label className="grid gap-1 min-w-0 font-medium">{credential}
            <Input key={form.selection} required type="password" autoComplete="off" spellCheck={false} disabled={disabled}
              value={form.apiKey} placeholder={cloud ? `Enter a new ${credential.toLowerCase()}` : `Enter ${credential.toLowerCase()}`}
              onChange={event => { setError(''); setForm(previous => ({ ...previous, apiKey: event.target.value })) }} />
          </label>
        </div>
        {cloud && <p className="text-xs text-dim">Stored credentials are hidden. Re-enter your {credential.toLowerCase()} to update this schedule.</p>}
        {!selectedModel ? <p role="status" className="text-dim">Choose a cloud decision model.</p> : <>
          {orderedFields.length > 0 && <div className="grid gap-3 sm:grid-cols-2">
            {orderedFields.map(field => <label key={field} className={'grid gap-1 min-w-0 font-medium' + (field === 'baseUrl' ? ' sm:col-span-2' : '')}>
              {cloudFieldLabel(field, provider)}
              <Input required disabled={disabled} type={field === 'baseUrl' ? 'url' : 'text'} pattern={field === 'baseUrl' ? 'https://.+' : undefined}
                autoComplete="off" spellCheck={false} placeholder={cloudFieldPlaceholder(field, provider)}
                value={form.fields[field] ?? ''} onChange={event => updateField(field, event.target.value)} />
            </label>)}
          </div>}
          {retired ? <p className="text-dim">{notice ?? 'This model is retired. Select a current model to continue.'}</p> : <>
            <p className="text-dim">{cloudProviderDescription(provider)}</p>
            {notice && <p className="text-dim">{notice}</p>}
          </>}
          <div className="flex flex-wrap items-center gap-2">
            <Clock3 size={16} aria-hidden="true" />
            <label htmlFor="builtin-cloud-cron" className="font-medium">Local cron · UTC</label>
            <select id="builtin-cloud-cron" className={compactSelect} value={form.cron} disabled={disabled} onChange={event => { setError(''); setForm(previous => ({ ...previous, cron: event.target.value })) }}>
              {cloudCronPresets.map(preset => <option key={preset.value} value={preset.value}>{preset.label}</option>)}
              {form.cron && !cloudCronPresets.some(preset => preset.value === form.cron) && <option value={form.cron}>{form.cron}</option>}
            </select>
            <code className="text-xs text-dim">{form.cron}</code>
          </div>
          <div role="note" className="flex items-start gap-2.5 rounded-[10px] border border-[color-mix(in_srgb,var(--focus)_45%,var(--line))] bg-[color-mix(in_srgb,var(--focus)_8%,var(--surface))] p-3">
            <AlertTriangle size={17} aria-hidden="true" className="mt-0.5 shrink-0 text-[color:var(--focus)]" />
            <p>
              <strong className="font-semibold">Review before enabling:</strong> Scheduled runs send image previews (up to 384 px, not originals) from existing and future classification jobs to {destination}. Animated GIF and WebP may send up to four frames per job. Previews may reveal private information. The provider’s retention policies and charges apply.
            </p>
          </div>
          <StorageNotice feedback={error ? { text: error, error: true } : null} />
          <div className="flex items-center gap-3 flex-wrap">
            <Button size="sm" disabled={disabled || retired || !selectedModel} type="submit">{saving ? 'Saving…' : cloud ? 'Update cloud schedule' : 'Enable cloud schedule'}</Button>
            {cloud && <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void disable()}>{deleting ? 'Disabling…' : 'Disable cloud schedule'}</Button>}
          </div>
        </>}
      </>}
    </form>}
  </div>
}

function BuiltinWorkersSection({ snapshot, onChanged }: {
  onChanged: () => void
  snapshot: ReturnType<typeof useSnapshot<Builtins>>
}) {
  const { data, loading, failed, reload } = snapshot
  const [busy, setBusy] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [taskFilter, setTaskFilter] = useState('all')
  const disabled = loading || failed || busy !== null
  const local = data ? data.local.map((worker, index) => ({ worker, index })).sort((a, b) => {
    const aRank = builtinTaskOrder.indexOf(a.worker.task as typeof builtinTaskOrder[number])
    const bRank = builtinTaskOrder.indexOf(b.worker.task as typeof builtinTaskOrder[number])
    return (aRank === -1 ? Number.MAX_SAFE_INTEGER : aRank) - (bRank === -1 ? Number.MAX_SAFE_INTEGER : bRank) || a.index - b.index
  }).map(entry => entry.worker) : []
  const visibleLocal = taskFilter === 'all' ? local : local.filter(worker => worker.task === taskFilter)
  const enabledCount = data ? data.local.filter(worker => worker.enabled).length : 0
  const allLocalEnabled = Boolean(data?.local.length) && enabledCount === data?.local.length

  async function mutate(key: string, action: () => Promise<unknown>, success?: string) {
    if (busy) return false
    setBusy(key)
    setFeedback(null)
    let ok = false
    try {
      await action()
      ok = true
      if (success) setFeedback({ text: success })
    } catch {
      setFeedback({ text: 'Could not save this change. Refreshing to check the current settings.', error: true })
    } finally {
      reload()
      onChanged()
      setBusy(null)
    }
    return ok
  }

  function saveCloud(input: CloudConfigInput) {
    return mutate('cloud', () => api.saveCloud(input), 'Cloud decision schedule saved.')
  }

  function deleteCloud() {
    return mutate('cloud-delete', () => api.deleteCloud(), 'Cloud decision schedule disabled.')
  }

  function toggleAllLocal() {
    void mutate('all', () => api.setBuiltin(undefined, !allLocalEnabled))
  }

  const showClassification = taskFilter === 'all' || taskFilter === 'image.classification'
  const classification = visibleLocal.filter(worker => worker.task === 'image.classification')
  const otherLocal = visibleLocal.filter(worker => worker.task !== 'image.classification')
  const cloudPanel = data && <CloudDecisionPanel models={data.cloudModels ?? []} cloud={data.cloud} disabled={disabled}
    saving={busy === 'cloud'} deleting={busy === 'cloud-delete'} onSave={saveCloud} onDelete={deleteCloud} />

  function workerRow(worker: typeof local[number]) {
    const labelText = builtinTaskLabel(worker.task)
    const Icon = builtinTaskIcons[worker.task as keyof typeof builtinTaskIcons] ?? Tags
    const modelText = worker.modelName || [worker.modelId, worker.modelRevision].filter(Boolean).join(' @ ') || 'Built-in model'
    return <label key={worker.task} className="policy-row ai-task-row border-b border-line cursor-pointer">
      <Icon size={17} aria-hidden="true" className="text-accent shrink-0" />
      <span className="min-w-0 font-medium">{labelText}<span className="block text-xs mt-0.5 font-normal text-dim">{modelText}{!worker.online && ' · Offline'}</span></span>
      <input type="checkbox" role="switch" className="policy-switch" aria-label={labelText} checked={worker.enabled} disabled={disabled}
        onChange={() => void mutate(worker.task, () => api.setBuiltin(worker.task, !worker.enabled))} />
    </label>
  }

  return <section aria-labelledby="builtin-workers-title">
    <div className="flex flex-wrap items-center gap-2">
      <h3 id="builtin-workers-title" className="font-semibold text-base mr-auto">Built-in workers</h3>
      {data && <label><span className="sr-only">Filter built-in workers by job type</span><select className={compactSelect} value={taskFilter} onChange={event => setTaskFilter(event.target.value)}>
        <option value="all">All job types</option>
        {local.map(worker => <option key={worker.task} value={worker.task}>{builtinTaskLabel(worker.task)}</option>)}
      </select></label>}
      {data && <Button size="sm" variant="outline" disabled={disabled || !data.local.length} onClick={toggleAllLocal}>{allLocalEnabled ? 'Disable all local' : 'Enable all local'}</Button>}
    </div>
    {data && <p className="mt-2 mb-3 text-[13px] text-dim">{enabledCount} of {data.local.length} local workers enabled. Cloud processing is configured separately.</p>}
    {loading && !data && <Skeleton variant="checks" count={6} label="Loading built-in workers…" />}
    {failed && <div className="storage-row">
      <StorageNotice feedback={{ text: data ? 'Could not refresh built-in workers. Showing the last known settings — changes are paused until a refresh succeeds.' : 'Could not load built-in workers.', error: true }} />
      <Button type="button" variant="outline" size="sm" disabled={loading} onClick={reload}>{loading ? 'Retrying…' : 'Retry'}</Button>
    </div>}
    <StorageNotice feedback={feedback} />
    {data && <div aria-busy={loading || busy !== null}>
      <div hidden={!showClassification}>{classification.map(workerRow)}{cloudPanel}</div>
      <div className="ai-builtin-grid">{otherLocal.map(workerRow)}</div>
      {data.local.length === 0 && <div className="border-t border-line pt-3"><CompactEmptyState illustration="workers" title="No built-in workers reported" description="Built-in worker settings are unavailable." /></div>}
    </div>}
  </section>
}

export const adminSection = {
  id: 'processing', label: 'Processing', icon: BrainCircuit,
  anchors: ['ml-people-title', 'ml-vector-title', 'ml-title', 'machine-learning', 'ml-workers', 'ml-jobs', 'ml-queue', 'ml-index'],
}

export function AdminExtension({ panel }: AdminExtensionProps) {
  const workers = useSnapshot(api.workers)
  const externalWorkers = useSnapshot(api.externalWorkers)
  const builtins = useSnapshot(api.builtins)
  const jobs = useSnapshot(api.jobs)
  const policy = useSnapshot(api.policy)
  const [runner] = useState(() => createBackfillRunner(api.backfill))
  const [vectorSettings] = useState(createVectorIndexPanelSettings)
  const [register, setRegister] = useState(false)
  const [revoke, setRevoke] = useState<ImageWorker | null>(null)
  const [changing, setChanging] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const closeRegistration = useCallback(() => setRegister(false), [])

  const refreshWorkers = workers.reload
  const refreshBuiltins = builtins.reload
  useEffect(() => {
    if (panel !== 'processing-ai') return
    function refresh() { refreshWorkers(); refreshBuiltins() }
    refresh()
    const timer = window.setInterval(refresh, 30_000)
    return () => window.clearInterval(timer)
  }, [panel, refreshWorkers, refreshBuiltins])

  function saveWorker(worker: ImageWorker) {
    const upsert = (previous: { workers: ImageWorker[] } | null) => {
      const list = previous?.workers ?? []
      return { workers: list.some((row) => row.id === worker.id) ? list.map((row) => row.id === worker.id ? worker : row) : [worker, ...list] }
    }
    workers.setData(upsert)
    externalWorkers.setData(upsert)
  }

  function reloadWorkers() {
    builtins.reload()
    externalWorkers.reload()
    workers.reload()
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

  return <>
    <div hidden={panel !== 'processing-ai'}>
      <SettingsRefresh scope="processing-ai" disabled={workers.loading || externalWorkers.loading || builtins.loading || policy.loading} busy={workers.loading || externalWorkers.loading || builtins.loading || policy.loading} onClick={() => { reloadWorkers(); policy.reload() }} />
      <AutomaticPolicyPanel builtins={builtins.data} snapshot={policy} workers={workers.data?.workers ?? null} onSaved={jobs.reload} />
      <div className="pt-4">
        {((workers.loading && !workers.data) || (builtins.loading && !builtins.data)) && <Skeleton variant="field" label="Loading workers…" />}
        {(workers.failed || builtins.failed || policy.failed) && <div className="storage-row"><p role="alert">Could not check worker availability.</p><Button type="button" onClick={() => { reloadWorkers(); policy.reload() }}>Retry</Button></div>}
        {workers.data && builtins.data && <LibraryBackfill builtins={builtins.data} policy={policy.data} workers={workers.data.workers} unavailable={workers.failed || builtins.failed || policy.failed || Boolean(changing)} runner={runner} onFinished={jobs.reload} />}
      </div>
      <div className="flex gap-5 flex-wrap mt-4">
        <Link className="settings-link" to={filteredHash('workers', 'ai')}>Manage workers <ArrowRight size={15} /></Link>
        <Link className="settings-link" to={filteredHash('jobs', 'ai')}>View jobs <ArrowRight size={15} /></Link>
      </div>
    </div>
    <div hidden={panel !== 'processing-index'}>
      <div className="settings-index">
        <VectorIndexPanel settings={vectorSettings} />
        <PeopleSettings vectorSettings={vectorSettings} />
        <div className="not-only:hidden"><CompactEmptyState illustration="indexing" title="Indexing and people grouping unavailable" description="These features are not enabled on this server." /></div>
      </div>
      <div className="flex gap-5 flex-wrap mt-3.5">
        <Link className="settings-link" to={filteredHash('workers', 'ai')}>Manage workers <ArrowRight size={15} /></Link>
        <Link className="settings-link" to={filteredHash('jobs', 'ai')}>View jobs <ArrowRight size={15} /></Link>
      </div>
    </div>
    <div hidden={panel !== 'workers-ai'}>
      <StorageNotice feedback={feedback} />
      <SettingsRefresh scope="workers-ai" disabled={workers.loading || externalWorkers.loading || builtins.loading || Boolean(changing)} busy={workers.loading || externalWorkers.loading || builtins.loading} onClick={reloadWorkers} />
      <BuiltinWorkersSection onChanged={reloadWorkers} snapshot={builtins} />
      <div className="pt-4">
        <div className="storage-row">
          <div className="storage-min">
            <div className="flex flex-wrap items-center gap-2">
              <Server size={17} aria-hidden="true" className="shrink-0 text-dim" />
              <h4 className="font-semibold">External AI workers</h4>
              {externalWorkers.data && <span className="text-xs text-dim">{externalWorkers.data.workers.length === 0 ? 'None registered' : `${externalWorkers.data.workers.length} registered`}</span>}
            </div>
            {Boolean(externalWorkers.data?.workers.length) && <p className="storage-meta">Only register workers you trust. External workers stay separate from built-in workers and cloud scheduling.</p>}
          </div>
          <div className="storage-actions">
            <Button type="button" size="sm" disabled={externalWorkers.loading || externalWorkers.failed || Boolean(changing)} onClick={() => setRegister(true)}>Register worker</Button>
          </div>
        </div>
        {externalWorkers.loading && !externalWorkers.data && <LoadingRegion label="Loading external workers…"><Bone w={196} h={20} /></LoadingRegion>}
        {externalWorkers.failed && <StorageNotice feedback={{ text: externalWorkers.data ? 'Could not refresh external workers. Showing the last known statuses.' : 'Could not load external workers.', error: true }} />}
        {externalWorkers.data && <WorkerList workers={externalWorkers.data.workers} changing={changing} disabled={externalWorkers.loading || externalWorkers.failed || Boolean(changing)} onAction={(worker, action) => {
          if (action === 'revoked') { setFeedback(null); setRevoke(worker) }
          else void changeStatus(worker, action)
        }} />}
        {externalWorkers.data?.workers.some(worker => worker.status === 'active') && <p className="storage-meta">Pausing or revoking a worker releases its jobs to other workers that can run them.</p>}
      </div>
      <p className="mt-4"><Link className="settings-link" to={filteredHash('jobs', 'ai')}>View AI jobs <ArrowRight size={15} /></Link></p>
      <p><Link className="settings-link" to={settingsSectionHash('processing')}>Open Processing <ArrowRight size={15} /></Link></p>
    </div>
    <div hidden={panel !== 'jobs-ai'}>
      <ImageJobsPanel snapshot={jobs} videoEnabled={!policy.failed && policy.data?.videoFaceEnabled === true} />
      <p className="mt-4"><Link className="settings-link" to={filteredHash('workers', 'ai')}>Manage AI workers <ArrowRight size={15} /></Link></p>
    </div>
    {register && <RegisterWorker onClose={closeRegistration} onRegistered={saveWorker} onUnconfirmed={reloadWorkers} />}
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
  </>
}
