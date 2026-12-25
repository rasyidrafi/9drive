import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, ArrowRight, Check, Copy, Plus, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { apiFetch, formatBytes } from '@/lib/api'
import { StorageNotice, errorMessage, type Feedback } from '@/pages/storage-settings-ui'
import {
  MEDIA_CHANGED_EVENT,
  buildAutomationPatch,
  buildRoutingPatch,
  failedMediaJobCount,
  formatMediaDate,
  formatMediaFormats,
  isAutomationDirty,
  isRoutingDirty,
  jobCountEntries,
  jobStatusLabel,
  mediaTaskLabels,
  mediaTasks,
  mediaWorkerActionLabel,
  mediaWorkerActions,
  mediaWorkerStatusLabels,
  notifyMediaChanged,
  routingChoices,
  routingDescription,
  validateMediaWorkerDraft,
  type AutomationDraft,
  type MediaOverview,
  type MediaWorker,
  type MediaWorkerDraft,
  type MediaWorkerRegistration,
  type MediaWorkerStatus,
  type RoutingDraft,
  type RoutingMode,
} from '@/pages/media-settings'
import { Link } from 'react-router-dom'
import { filteredHash } from '@/pages/settings-navigation'
import './settings-media.css'

const REFRESH_INTERVAL_MS = 15_000

function blankWorkerDraft(): MediaWorkerDraft {
  return { name: '', tasks: [], maxConcurrency: '1' }
}

function useMediaOverview() {
  const [data, setData] = useState<MediaOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const sequence = useRef(0)

  const refresh = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const attempt = ++sequence.current
    setLoading(true)
    try {
      const overview = await apiFetch<MediaOverview>('/system/media/overview', { signal: controller.signal, cache: 'no-store' })
      if (controller.signal.aborted || attempt !== sequence.current) return
      setData(overview)
      setError('')
    } catch (reason) {
      if (controller.signal.aborted || attempt !== sequence.current) return
      setError(errorMessage(reason, 'Could not load media settings.'))
    } finally {
      if (!controller.signal.aborted && attempt === sequence.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh()
    }, REFRESH_INTERVAL_MS)
    const onChanged = () => { void refresh() }
    const onVisibility = () => { if (document.visibilityState === 'visible') void refresh() }
    window.addEventListener(MEDIA_CHANGED_EVENT, onChanged)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener(MEDIA_CHANGED_EVENT, onChanged)
      document.removeEventListener('visibilitychange', onVisibility)
      request.current?.abort()
      sequence.current++
    }
  }, [refresh])

  return { data, setData, loading, error, refresh }
}

function TimeText({ value, fallback }: { value: string | null | undefined; fallback: string }) {
  if (!value || !Number.isFinite(Date.parse(value))) return <>{fallback}</>
  return <time dateTime={value}>{formatMediaDate(value)}</time>
}

function RefreshButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  return <Button type="button" size="sm" variant="outline" onClick={onClick} disabled={loading} aria-busy={loading}>
    <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />Refresh
  </Button>
}

function OverviewError({ error, data, loading, onRetry }: {
  error: string
  data: MediaOverview | null
  loading: boolean
  onRetry: () => void
}) {
  if (!error) return null
  return <div className="storage-row">
    <StorageNotice feedback={{ text: data ? `${error} Showing the last known values — changes are paused until a refresh succeeds.` : error, error: true }} />
    <Button type="button" variant="outline" size="sm" disabled={loading} onClick={onRetry}>{loading ? 'Retrying…' : 'Retry'}</Button>
  </div>
}

function WorkersLoading() {
  return <LoadingRegion label="Loading media workers…" className="storage-stack">
    <div className="settings-media-facts">
      {Array.from({ length: 4 }, (_, index) => <Lines key={index} />)}
    </div>
    <div className="storage-stack">
      <Bone w={172} h={21} />
      <Lines width="78%" />
      <Bone w={132} h={36} />
    </div>
  </LoadingRegion>
}

function ProcessingLoading() {
  return <LoadingRegion label="Loading media processing…" className="storage-stack">
    <Bone w={190} h={21} />
    <div className="storage-stack">
      <Lines width="68%" />
      <Lines width="54%" />
    </div>
    <div className="settings-media-facts">
      {Array.from({ length: 2 }, (_, index) => <Lines key={index} />)}
    </div>
    <Bone w={154} h={36} />
  </LoadingRegion>
}

/** Built-in worker health, external registration per task, and thumbnail routing. */
export function MediaWorkers() {
  const { data, setData, loading, error, refresh } = useMediaOverview()
  const [routingDraft, setRoutingDraft] = useState<RoutingDraft | null>(null)
  const [routingFeedback, setRoutingFeedback] = useState<Feedback | null>(null)
  const [savingRouting, setSavingRouting] = useState(false)
  const [registerOpen, setRegisterOpen] = useState(false)
  const [registerDraft, setRegisterDraft] = useState<MediaWorkerDraft>(blankWorkerDraft)
  const [registerError, setRegisterError] = useState('')
  const [registerFailed, setRegisterFailed] = useState(false)
  const [registering, setRegistering] = useState(false)
  const [issued, setIssued] = useState<MediaWorkerRegistration | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')
  const [workerFeedback, setWorkerFeedback] = useState<Feedback | null>(null)
  const [changingWorker, setChangingWorker] = useState<string | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<MediaWorker | null>(null)
  const [revokeError, setRevokeError] = useState('')

  const savedRouting: RoutingDraft | null = data
    ? { imageRouting: data.policy.imageRouting, videoRouting: data.policy.videoRouting }
    : null
  const routing = routingDraft ?? savedRouting

  useEffect(() => {
    if (!data) return
    const saved = { imageRouting: data.policy.imageRouting, videoRouting: data.policy.videoRouting }
    setRoutingDraft((previous) => previous === null || !isRoutingDirty(previous, saved) ? saved : previous)
  }, [data?.policy.imageRouting, data?.policy.videoRouting])

  const routingDirty = Boolean(data && routing && isRoutingDirty(routing, data.policy))
  const readBlocked = loading || Boolean(error)
  const workerActionsDisabled = readBlocked || Boolean(changingWorker)

  async function saveRouting(event: FormEvent) {
    event.preventDefault()
    if (!data || !routing || savingRouting || readBlocked) return
    const patch = buildRoutingPatch(routing, data.policy)
    if (!Object.keys(patch).length) return
    setSavingRouting(true)
    setRoutingFeedback(null)
    try {
      await apiFetch<void>('/system/media/policy', { method: 'PATCH', body: JSON.stringify(patch) })
      setData((previous) => previous ? { ...previous, policy: { ...previous.policy, ...patch } } : previous)
      setRoutingDraft(routing)
      setRoutingFeedback({ text: 'Thumbnail routing saved.' })
      notifyMediaChanged()
    } catch {
      setRoutingFeedback({ text: 'Could not save routing. Refresh to check the current policy.', error: true })
      void refresh()
    } finally {
      setSavingRouting(false)
    }
  }

  function resetRouting() {
    if (!savedRouting) return
    setRoutingDraft(savedRouting)
    setRoutingFeedback(null)
  }

  function changeRouting(field: keyof RoutingDraft, value: RoutingMode) {
    if (!routing) return
    setRoutingFeedback(null)
    setRoutingDraft({ ...routing, [field]: value })
  }

  function openRegister() {
    setRegisterDraft(blankWorkerDraft())
    setRegisterError('')
    setRegisterFailed(false)
    setRegisterOpen(true)
  }

  function closeRegister() {
    if (registering) return
    setRegisterOpen(false)
    setRegisterError('')
    setRegisterFailed(false)
  }

  function toggleTask(task: MediaWorkerDraft['tasks'][number], checked: boolean) {
    setRegisterError('')
    setRegisterDraft((previous) => ({
      ...previous,
      tasks: checked
        ? mediaTasks.filter((candidate) => candidate === task || previous.tasks.includes(candidate))
        : previous.tasks.filter((candidate) => candidate !== task),
    }))
  }

  async function registerWorker(event: FormEvent) {
    event.preventDefault()
    if (registering || registerFailed) return
    const config = validateMediaWorkerDraft(registerDraft)
    if (typeof config === 'string') {
      setRegisterError(config)
      return
    }
    setRegistering(true)
    setRegisterError('')
    try {
      const registration = await apiFetch<MediaWorkerRegistration>('/system/media/workers', {
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify(config),
      })
      if (!registration?.token) throw new Error('Registration returned no token')
      setRegisterOpen(false)
      setRegisterDraft(blankWorkerDraft())
      setRegisterError('')
      setRegisterFailed(false)
      setIssued(registration)
      setCopyState('idle')
      setWorkerFeedback({ text: 'Worker registered and active.' })
      notifyMediaChanged()
    } catch {
      setRegisterFailed(true)
      setRegisterError('Could not confirm registration. Check the workers list before trying again. If a worker was created, revoke it before registering a replacement.')
      notifyMediaChanged()
    } finally {
      setRegistering(false)
    }
  }

  function closeIssued() {
    setIssued(null)
    setCopyState('idle')
  }

  async function copyToken() {
    if (!issued) return
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable')
      await navigator.clipboard.writeText(issued.token)
      setCopyState('copied')
    } catch {
      setCopyState('error')
    }
  }

  async function changeWorkerStatus(worker: MediaWorker, status: MediaWorkerStatus) {
    if (changingWorker || readBlocked) return
    setChangingWorker(worker.id)
    setWorkerFeedback(null)
    setRevokeError('')
    try {
      await apiFetch<void>(`/system/media/workers/${encodeURIComponent(worker.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      })
      setData((previous) => previous ? {
        ...previous,
        workers: previous.workers.map((candidate) => candidate.id === worker.id ? { ...candidate, status } : candidate),
      } : previous)
      const message = status === 'paused' ? `${worker.name} paused.` : status === 'active' ? `${worker.name} resumed.` : `${worker.name} revoked.`
      setWorkerFeedback({ text: message })
      if (status === 'revoked') setRevokeTarget(null)
      notifyMediaChanged()
    } catch {
      const message = 'Could not change worker status. Refresh to check its current state.'
      if (status === 'revoked') setRevokeError(message)
      else setWorkerFeedback({ text: message, error: true })
      void refresh()
    } finally {
      setChangingWorker(null)
    }
  }


  return <div id="media-workers" className="storage-stack settings-media">
    <div className="storage-row">
      <div className="settings-media-heading">
        <h4 className="font-semibold">Thumbnail workers</h4>
        <p className="storage-meta">Built-in and external thumbnail workers, routing and online status.</p>
      </div>
      <RefreshButton loading={loading} onClick={() => void refresh()} />
    </div>

    {loading && !data && <WorkersLoading />}
    <OverviewError error={error} data={data} loading={loading} onRetry={() => void refresh()} />

    {data && <div className="storage-stack" aria-busy={loading}>
      <div className="settings-media-section" aria-labelledby="media-builtin-title">
        <div className="storage-row">
          <div className="settings-media-heading">
            <h4 id="media-builtin-title" className="font-semibold">Built-in worker</h4>
            <p className="storage-meta">Runs image and video thumbnail jobs on this server.</p>
          </div>
          <span className="settings-media-status" data-online={data.builtin.online}>
            <span className="settings-media-dot" data-online={data.builtin.online} aria-hidden="true" />
            {data.builtin.online ? 'Online' : 'Offline'}
          </span>
        </div>
        <dl className="settings-media-facts" aria-label="Built-in worker health">
          <div><dt>Last seen</dt><dd><TimeText value={data.builtin.lastSeenAt} fallback="Never" /></dd></div>
          <div><dt>Capacity</dt><dd>{data.builtin.capacity} {data.builtin.capacity === 1 ? 'job' : 'jobs'}</dd></div>
          <div><dt>Formats</dt><dd>{formatMediaFormats(data.builtin.formats)}</dd></div>
          <div><dt>Tasks</dt><dd>{mediaTasks.map((task) => mediaTaskLabels[task]).join(', ')}</dd></div>
        </dl>
      </div>

      <form className="settings-media-section storage-stack" onSubmit={saveRouting} aria-labelledby="media-routing-title">
        <div className="settings-media-heading">
          <h4 id="media-routing-title" className="font-semibold">Thumbnail routing</h4>
          <p className="storage-meta">Choose how each thumbnail task picks a worker. AI processing keeps its own worker grants and never inherits these routes.</p>
        </div>
        {routing && <div className="storage-columns">
          <label className="storage-field" htmlFor="media-image-routing">Image thumbnail routing
            <select id="media-image-routing" value={routing.imageRouting} disabled={savingRouting || readBlocked}
              aria-describedby="media-image-routing-help" onChange={(event) => changeRouting('imageRouting', event.target.value as RoutingMode)}>
              {routingChoices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
            </select>
            <span className="storage-meta" id="media-image-routing-help">{routingDescription(routing.imageRouting)}</span>
            {!data.policy.imageEnabled && <span className="storage-meta">Automatic image thumbnails are off in Media processing.</span>}
          </label>
          <label className="storage-field" htmlFor="media-video-routing">Video thumbnail routing
            <select id="media-video-routing" value={routing.videoRouting} disabled={savingRouting || readBlocked}
              aria-describedby="media-video-routing-help" onChange={(event) => changeRouting('videoRouting', event.target.value as RoutingMode)}>
              {routingChoices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
            </select>
            <span className="storage-meta" id="media-video-routing-help">{routingDescription(routing.videoRouting)}</span>
            {!data.policy.videoEnabled && <span className="storage-meta">Automatic video thumbnails are off in Media processing.</span>}
          </label>
        </div>}
        <StorageNotice feedback={routingFeedback} />
        {routingDirty && <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={savingRouting || readBlocked} onClick={resetRouting}>Reset changes</Button>
          <Button type="submit" disabled={savingRouting || readBlocked}>{savingRouting ? 'Saving…' : 'Save routing'}</Button>
        </div>}
      </form>

      <div className="settings-media-section" aria-labelledby="media-external-title">
        <div className="storage-row">
          <div className="settings-media-heading">
            <h4 id="media-external-title" className="font-semibold">External workers</h4>
            <p className="storage-meta">Registered workers are separate from AI workers and only receive the thumbnail tasks you approve.</p>
          </div>
          <Button type="button" size="sm" disabled={workerActionsDisabled} onClick={openRegister}>
            <Plus size={16} aria-hidden="true" />Register worker
          </Button>
        </div>
        <StorageNotice feedback={workerFeedback} />
        {data.workers.length === 0
          ? <CompactEmptyState illustration="workers" title="No external workers registered" description="Register a trusted worker to generate thumbnails off this server." />
          : <ul className="settings-media-list" aria-label="External media workers">
            {data.workers.map((worker) => <li key={worker.id}>
              <div className="storage-row">
                <div className="settings-media-worker-main">
                  <div className="settings-media-worker-name">
                    <p className="font-semibold">{worker.name}</p>
                    <span className="settings-media-badge" data-status={worker.status}>{mediaWorkerStatusLabels[worker.status]}</span>
                    <span className="settings-media-status" data-online={worker.online}>
                      <span className="settings-media-dot" data-online={worker.online} aria-hidden="true" />{worker.online ? 'Online' : 'Offline'}
                    </span>
                  </div>
                  <p className="storage-meta">
                    {worker.grants.length ? worker.grants.map((grant) => mediaTaskLabels[grant.task]).join(' · ') : 'No task grants'}
                    {' · '}Capacity {worker.capacity} {worker.capacity === 1 ? 'job' : 'jobs'}
                  </p>
                  <p className="storage-meta">
                    Last seen <TimeText value={worker.lastSeenAt} fallback="Never" /> · Formats {formatMediaFormats(worker.formats)}
                  </p>
                </div>
                <div className="storage-actions">
                  {mediaWorkerActions(worker.status).map((action) => <Button key={action} type="button" size="sm"
                    variant={action === 'revoked' ? 'danger' : 'outline'}
                    aria-label={`${mediaWorkerActionLabel(action)} ${worker.name}`}
                    disabled={workerActionsDisabled}
                    onClick={() => {
                      if (action === 'revoked') {
                        setWorkerFeedback(null)
                        setRevokeError('')
                        setRevokeTarget(worker)
                      } else {
                        void changeWorkerStatus(worker, action)
                      }
                    }}>{changingWorker === worker.id ? 'Updating…' : mediaWorkerActionLabel(action)}</Button>)}
                </div>
              </div>
            </li>)}
          </ul>}
        {data.workers.length > 0 && <p className="storage-meta">Pausing or revoking a worker releases its unfinished jobs to other eligible workers.</p>}
      </div>

    </div>}

    <p><Link className="settings-link" to={filteredHash('jobs', 'thumbnails')}>View jobs <ArrowRight size={15} /></Link></p>

    <Dialog open={registerOpen} title="Register external worker"
      description="External workers run thumbnail jobs outside this server and need explicit approval for source access."
      className="storage-dialog" onClose={closeRegister}>
      <form className="storage-stack" autoComplete="off" onSubmit={registerWorker}>
        <fieldset className="storage-stack" disabled={registering || registerFailed}>
          <label className="storage-field">Worker name<Input required maxLength={80} value={registerDraft.name}
            onChange={(event) => { setRegisterError(''); setRegisterDraft((previous) => ({ ...previous, name: event.target.value })) }} /></label>
          <fieldset className="settings-media-task-choices">
            <legend className="font-semibold">Approved tasks</legend>
            {mediaTasks.map((task) => <label key={task} className="storage-check items-start">
              <input type="checkbox" checked={registerDraft.tasks.includes(task)} onChange={(event) => toggleTask(task, event.target.checked)} />
              <span>
                <strong className="block font-semibold">{mediaTaskLabels[task]}</strong>
                <span className="storage-meta block">{task === 'image.thumbnail'
                  ? 'Read image content to generate thumbnails.'
                  : 'Read video content to extract representative thumbnail frames.'}</span>
              </span>
            </label>)}
          </fieldset>
          <label className="storage-field">Maximum concurrent jobs<Input required type="number" min={1} max={8} step={1}
            value={registerDraft.maxConcurrency} onChange={(event) => { setRegisterError(''); setRegisterDraft((previous) => ({ ...previous, maxConcurrency: event.target.value })) }} /></label>
          <div className="settings-media-warning" role="note">
            <AlertTriangle size={17} aria-hidden="true" />
            <p>External workers receive lease-scoped access to the original image or video content for the tasks you approve. They never receive your storage credentials. Only register software you trust.</p>
          </div>
        </fieldset>
        <StorageNotice feedback={registerError ? { text: registerError, error: true } : null} />
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={registering} onClick={closeRegister}>{registerFailed ? 'Close' : 'Cancel'}</Button>
          {!registerFailed && <Button type="submit" disabled={registering}>{registering ? 'Registering…' : 'Approve and register'}</Button>}
        </div>
      </form>
    </Dialog>

    <Dialog open={Boolean(revokeTarget)} title="Revoke worker?"
      description="This permanently disables the worker’s credentials. To reconnect it, register a new worker."
      className="storage-dialog" onClose={() => { if (!changingWorker) { setRevokeError(''); setRevokeTarget(null) } }}>
      {revokeTarget && <div className="storage-stack">
        <p className="storage-inset font-semibold">{revokeTarget.name}</p>
        <p className="storage-meta">Any job leased by this worker is released to another eligible worker. No new jobs are granted to it.</p>
        {revokeError && <StorageNotice feedback={{ text: revokeError, error: true }} />}
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={Boolean(changingWorker)} onClick={() => { setRevokeError(''); setRevokeTarget(null) }}>Cancel</Button>
          <Button type="button" variant="danger" disabled={Boolean(changingWorker) || readBlocked}
            onClick={() => void changeWorkerStatus(revokeTarget, 'revoked')}>{changingWorker === revokeTarget.id ? 'Revoking…' : 'Revoke worker'}</Button>
        </div>
      </div>}
    </Dialog>

    <Dialog open={Boolean(issued)} title="Worker registered"
      description="Copy this one-time token now. It is not stored and cannot be shown again."
      className="storage-dialog" onClose={closeIssued}>
      {issued && <div className="storage-stack">
        <div className="storage-inset">
          <p className="font-semibold">{issued.worker.name}</p>
          <p className="storage-meta">Active · Worker ID <code className="settings-media-code">{issued.worker.id}</code></p>
        </div>
        <label className="storage-field" htmlFor="media-worker-token">Worker token
          <Input id="media-worker-token" readOnly value={issued.token} autoComplete="off" spellCheck={false}
            onFocus={(event) => event.target.select()} />
        </label>
        <p className="storage-meta">Give this token to the worker over a secure channel. Revoke the worker in this list to invalidate it.</p>
        {copyState === 'error' && <StorageNotice feedback={{ text: 'Could not copy automatically. Select the token and copy it manually.', error: true }} />}
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" onClick={() => void copyToken()}>
            {copyState === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
            {copyState === 'copied' ? 'Copied' : 'Copy token'}
          </Button>
          <Button type="button" onClick={closeIssued}>Done</Button>
        </div>
      </div>}
    </Dialog>
  </div>
}

/** Recent thumbnail jobs, counts and failed-job retry (admin Jobs). */
export function MediaJobs() {
  const { data, loading, error, refresh } = useMediaOverview()
  const [busy, setBusy] = useState(false)
  const [retryFeedback, setRetryFeedback] = useState<Feedback | null>(null)
  const failedCount = data ? failedMediaJobCount(data) : 0
  const readBlocked = loading || Boolean(error)
  const countEntries = data ? jobCountEntries(data.counts) : []

  async function retryFailed() {
    if (!data || busy || readBlocked || failedCount === 0) return
    setBusy(true)
    setRetryFeedback(null)
    try {
      await apiFetch<void>('/system/media/retry', { method: 'POST', body: JSON.stringify({}) })
      setRetryFeedback({ text: 'Failed media jobs queued for retry.' })
      notifyMediaChanged()
    } catch {
      setRetryFeedback({ text: 'Could not retry failed jobs. Refresh to check the current job counts.', error: true })
      void refresh()
    } finally {
      setBusy(false)
    }
  }

  return <section className="storage-stack settings-media" aria-label="Media jobs">
    <div className="storage-row">
      <p className="storage-meta">Recent thumbnail jobs show management metadata only.</p>
      <RefreshButton loading={loading} onClick={() => void refresh()} />
    </div>
    {loading && !data && <WorkersLoading />}
    <OverviewError error={error} data={data} loading={loading} onRetry={() => void refresh()} />
    {data && <div className="storage-stack" aria-busy={loading}>
      <div className="settings-media-section">
        <div className="settings-media-heading">
          <h3 className="font-semibold">Media jobs</h3>
          <p className="storage-meta">Recent thumbnail jobs show management metadata only.</p>
        </div>
        {countEntries.length > 0 && <dl className="settings-media-counts" aria-label="Media job counts">
          {countEntries.map((entry) => <div key={entry.status}>
            <dt className="storage-meta">{entry.label}</dt>
            <dd className="font-semibold tabular-nums">{entry.count.toLocaleString()}</dd>
          </div>)}
        </dl>}
        {data.jobs.length === 0
          ? <CompactEmptyState illustration="jobs" title="No media jobs yet" description="Thumbnail jobs appear here after uploads, imports or backfill." />
          : <ul className="settings-media-jobs" aria-label="Recent media jobs">
            {data.jobs.map((job) => <li key={job.id} className="settings-media-job" data-file-id={job.fileId}>
              <div className="settings-media-job-head">
                <span className="settings-media-job-file">{job.fileName || 'Untitled file'}</span>
                <span className="settings-media-badge">{mediaTaskLabels[job.task]}</span>
                <span className="settings-media-badge" data-status={job.status}>{jobStatusLabel(job.status)}</span>
              </div>
              <dl className="settings-media-job-meta">
                <div><dt>Attempt</dt><dd>{job.attempt}</dd></div>
                <div><dt>Worker</dt><dd>{job.workerId ? <code className="settings-media-code">{job.workerId}</code> : '—'}</dd></div>
                <div><dt>Error</dt><dd>{job.errorCode ? <code className="settings-media-code">{job.errorCode}</code> : '—'}</dd></div>
                <div><dt>Updated</dt><dd><TimeText value={job.updatedAt} fallback="—" /></dd></div>
              </dl>
            </li>)}
          </ul>}
      </div>
      <div className="settings-media-section storage-row" aria-labelledby="media-retry-title">
        <div className="settings-media-heading">
          <h4 id="media-retry-title" className="font-semibold">Retry failed jobs</h4>
          <p className="storage-meta">{failedCount > 0
            ? `${failedCount} failed ${failedCount === 1 ? 'job is' : 'jobs are'} ready to retry with the current routing policy.`
            : 'No failed media jobs need retry.'}</p>
        </div>
        <Button type="button" variant="outline" disabled={failedCount === 0 || busy || readBlocked} onClick={() => void retryFailed()}>
          {busy ? 'Retrying…' : 'Retry failed jobs'}
        </Button>
      </div>
      <StorageNotice feedback={retryFeedback} />
    </div>}
    <p><Link className="settings-link" to={filteredHash('workers', 'thumbnails')}>Manage workers <ArrowRight size={15} /></Link></p>
  </section>
}

/** Automatic thumbnail generation, derivative storage and resumable backfill. */
export function MediaProcessing() {
  const { data, setData, loading, error, refresh } = useMediaOverview()
  const [automationDraft, setAutomationDraft] = useState<AutomationDraft | null>(null)
  const [automationFeedback, setAutomationFeedback] = useState<Feedback | null>(null)
  const [savingAutomation, setSavingAutomation] = useState(false)
  const [busy, setBusy] = useState<'backfill' | null>(null)
  const [backfillFeedback, setBackfillFeedback] = useState<Feedback | null>(null)

  const automation = automationDraft ?? (data
    ? { imageEnabled: data.policy.imageEnabled, videoEnabled: data.policy.videoEnabled }
    : null)

  useEffect(() => {
    if (!data) return
    const saved = { imageEnabled: data.policy.imageEnabled, videoEnabled: data.policy.videoEnabled }
    setAutomationDraft((previous) => previous === null || !isAutomationDirty(previous, saved) ? saved : previous)
  }, [data?.policy.imageEnabled, data?.policy.videoEnabled])

  const automationDirty = Boolean(data && automation && isAutomationDirty(automation, data.policy))
  const readBlocked = loading || Boolean(error)
  const actionsDisabled = readBlocked || Boolean(busy) || savingAutomation

  async function saveAutomation(event: FormEvent) {
    event.preventDefault()
    if (!data || !automation || savingAutomation || readBlocked) return
    const patch = buildAutomationPatch(automation, data.policy)
    if (!Object.keys(patch).length) return
    setSavingAutomation(true)
    setAutomationFeedback(null)
    try {
      await apiFetch<void>('/system/media/policy', { method: 'PATCH', body: JSON.stringify(patch) })
      setData((previous) => previous ? { ...previous, policy: { ...previous.policy, ...patch } } : previous)
      setAutomationDraft({ ...automation, ...patch })
      setAutomationFeedback({ text: 'Automatic generation saved.' })
      notifyMediaChanged()
    } catch {
      setAutomationFeedback({ text: 'Could not save automatic generation. Refresh to check the current policy.', error: true })
      void refresh()
    } finally {
      setSavingAutomation(false)
    }
  }

  function resetAutomation() {
    if (!data) return
    setAutomationDraft({ imageEnabled: data.policy.imageEnabled, videoEnabled: data.policy.videoEnabled })
    setAutomationFeedback(null)
  }

  async function startBackfill() {
    if (!data || busy || savingAutomation || readBlocked || data.policy.backfillActive) return
    setBusy('backfill')
    setBackfillFeedback(null)
    try {
      await apiFetch<void>('/system/media/backfill', { method: 'POST', body: JSON.stringify({}) })
      setBackfillFeedback({ text: 'Backfill started. Missing thumbnails are queued in bounded, resumable batches.' })
      notifyMediaChanged()
    } catch {
      setBackfillFeedback({ text: 'Could not start backfill. Refresh to check its current state.', error: true })
      void refresh()
    } finally {
      setBusy(null)
    }
  }

  const turningOff = Boolean(data && automation && (
    (data.policy.imageEnabled && !automation.imageEnabled) ||
    (data.policy.videoEnabled && !automation.videoEnabled)
  ))

  return <section id="media-processing" className="storage-stack settings-media" aria-label="Thumbnails">
    <div className="storage-row">
      <p className="storage-meta">Automatic thumbnail generation, server storage and library backfill.</p>
      <RefreshButton loading={loading} onClick={() => void refresh()} />
    </div>

    {loading && !data && <ProcessingLoading />}
    <OverviewError error={error} data={data} loading={loading} onRetry={() => void refresh()} />

    {data && <div className="storage-stack" aria-busy={loading}>
      <form className="settings-media-section storage-stack" onSubmit={saveAutomation} aria-labelledby="media-automation-title">
        <div className="settings-media-heading">
          <h4 id="media-automation-title" className="font-semibold">Automatic generation</h4>
          <p className="storage-meta">Generate thumbnails for new uploads and imports. Image and video processing are enabled separately; AI processing is configured under AI features and does not follow these settings.</p>
        </div>
        {automation && <fieldset className="storage-stack" disabled={savingAutomation || readBlocked}>
          <label className="storage-check items-start">
            <input type="checkbox" checked={automation.imageEnabled}
              onChange={(event) => { setAutomationFeedback(null); setAutomationDraft({ ...automation, imageEnabled: event.target.checked }) }} />
            <span>
              <strong className="block font-semibold">Image thumbnails</strong>
              <span className="storage-meta block">Generate 384 px WebP previews for new images automatically.</span>
            </span>
          </label>
          <label className="storage-check items-start">
            <input type="checkbox" checked={automation.videoEnabled}
              onChange={(event) => { setAutomationFeedback(null); setAutomationDraft({ ...automation, videoEnabled: event.target.checked }) }} />
            <span>
              <strong className="block font-semibold">Video thumbnails</strong>
              <span className="storage-meta block">Extract a representative frame as a 384 px WebP preview for new videos automatically.</span>
            </span>
          </label>
        </fieldset>}
        <p className="storage-meta">Media profile 1 · up to 384 px, aspect preserved, WebP quality 75. Originals are never modified. Turning a type off does not delete existing thumbnails.</p>
        {turningOff && <p className="storage-meta">Turning off automatic generation stops queuing new jobs for that type. Queued jobs may finish, and existing thumbnails stay available.</p>}
        <StorageNotice feedback={automationFeedback} />
        {automationDirty && <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={savingAutomation || readBlocked} onClick={resetAutomation}>Reset changes</Button>
          <Button type="submit" disabled={savingAutomation || readBlocked}>{savingAutomation ? 'Saving…' : 'Save automatic generation'}</Button>
        </div>}
      </form>

      <div className="settings-media-section" aria-labelledby="media-storage-title">
        <div className="settings-media-heading">
          <h4 id="media-storage-title" className="font-semibold">Storage</h4>
          <p className="storage-meta">Derived thumbnails are stored on the server separately from originals.</p>
        </div>
        <dl className="settings-media-facts" aria-label="Media storage">
          <div><dt>Generated thumbnails</dt><dd>{formatBytes(data.outputBytes)}</dd></div>
          <div><dt>Output profile</dt><dd>Profile 1 · 384 px WebP, quality 75</dd></div>
        </dl>
        <p className="storage-meta">Only WebP thumbnails are stored here. Original files stay in connected storage, and cached thumbnails can be regenerated.</p>
      </div>

      <div className="settings-media-section" aria-labelledby="media-backfill-title">
        <div className="storage-row">
          <div className="settings-media-heading">
            <h4 id="media-backfill-title" className="font-semibold">Backfill existing library</h4>
            <p className="storage-meta">Queue missing thumbnails for existing images and videos in bounded, resumable batches. Visible misses and new uploads are prioritized ahead of backfill.</p>
          </div>
          <span className="settings-media-badge" data-status={data.policy.backfillActive ? 'active' : undefined}>
            {data.policy.backfillActive ? 'Backfill active' : 'Idle'}
          </span>
        </div>
        <div className="storage-actions">
          <Button type="button" disabled={data.policy.backfillActive || actionsDisabled} onClick={() => void startBackfill()}>
            {busy === 'backfill' ? 'Starting…' : data.policy.backfillActive ? 'Backfill is running' : 'Start backfill'}
          </Button>
        </div>
        <StorageNotice feedback={backfillFeedback} />
      </div>

    </div>}
    <div className="flex gap-5 flex-wrap">
      <Link className="settings-link" to={filteredHash('workers', 'thumbnails')}>Manage workers <ArrowRight size={15} /></Link>
      <Link className="settings-link" to={filteredHash('jobs', 'thumbnails')}>View jobs <ArrowRight size={15} /></Link>
    </div>
  </section>
}
