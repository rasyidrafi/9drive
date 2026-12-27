import { usePanelActive, useVisibleToken } from './settings-panel'
import {
  type Dispatch,
  type FormEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { useToast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import {
  type ProcessingOverview,
  parseProcessingOverviewResponse,
  parseProcessingJob,
  recentWorkerStats,
} from './processing-workers-activity'
import {
  type ProcessingRegistry,
  type ProcessingRegistryWorker,
  type ProcessingTask,
  type ProcessingWorkerConfig,
  type ProcessingWorkerDraft,
  BUILTIN_PROCESSING_WORKER_ID,
  parseProcessingRegistryResponse,
  readPlainRecord,
  processingTasks,
  validateProcessingWorkerDraft,
} from './processing-workers'
import {
  buildProcessingRoutingPayload,
  isProcessingRoutingDirty,
  parseProcessingRoutingResponse,
  validateProcessingRoutingDraft,
  withProcessingRoutingMode,
  withProcessingRoutingWorker,
  type ProcessingRouting,
  type ProcessingRoutingMode,
} from './processing-workers-routing'
import { workerFleet } from './worker-fleet'
import { hasIssuedWorkerToken } from './worker-registration'
import { useProcessingWorkerBase } from './processing-workers-scope'

export const PROCESSING_REFRESH_INTERVAL_MS = 5_000

export type ProcessingDashboardData = {
  fleet: ReturnType<typeof workerFleet>
  registry: ProcessingRegistry
  overview: ProcessingOverview
}

type DashboardQuery = { revision: number }
type DashboardSetter = Dispatch<SetStateAction<ProcessingDashboardData | null>>

async function loadProcessingDashboard(
  { signal, base }: { signal: AbortSignal; base: string },
): Promise<ProcessingDashboardData> {
  const [registryRaw, overviewRaw] = await Promise.all([
    apiFetch<unknown>(`${base}?activity=recent`, { signal, cache: 'no-store' }),
    apiFetch<unknown>(`${base}/processing`, { signal, cache: 'no-store' }),
  ])
  const registry = parseProcessingRegistryResponse(registryRaw)
  const overview = parseProcessingOverviewResponse(overviewRaw)
  if (registry === null || overview === null) {
    throw new Error('Worker dashboard returned unexpected data.')
  }
  const activity = readPlainRecord(registryRaw)?.activity
  if (Array.isArray(activity)) {
    const existing = new Set(overview.jobs.map((job) => job.id))
    const recent = activity.map(parseProcessingJob).filter((job) => job !== null).filter((job) => !existing.has(job.id))
    overview.jobs.push(...recent)
    overview.stats.push(...recentWorkerStats(recent))
  }
  return { registry, overview, fleet: workerFleet(registryRaw) }
}

export function useProcessingDashboard() {
  const active = usePanelActive()
  const base = useProcessingWorkerBase()
  const [revision, setRevision] = useState(0)
  const query = useMemo<DashboardQuery>(() => ({ revision }), [revision])
  const [data, setData] = useState<ProcessingDashboardData | null>(null)
  const [settled, setSettled] = useState<{
    query: DashboardQuery
    error: string
    checkedAt: string | null
  } | null>(null)
  const reload = useCallback(() => setRevision((value) => value + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    void loadProcessingDashboard({ signal: controller.signal, base })
      .then((result) => {
        if (controller.signal.aborted) return
        setData(result)
        setSettled({ query, error: '', checkedAt: new Date().toISOString() })
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setSettled((previous) => ({
          query,
          error: errorMessage(reason, 'Could not load worker dashboard.'),
          checkedAt: previous?.checkedAt ?? null,
        }))
      })
    return () => controller.abort()
  }, [query, base])

  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') reload()
    }, PROCESSING_REFRESH_INTERVAL_MS)
    function onVisibilityChange() {
      if (document.visibilityState === 'visible') reload()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [active, reload])

  const loading = settled?.query !== query
  const error = loading ? '' : settled.error
  const checkedAt = settled === null ? null : settled.checkedAt
  return {
    data,
    setData,
    loading,
    error,
    reload,
    readBlocked: loading || error !== '',
    checkedAt,
  }
}

type RoutingEditorOptions = {
  availableTasks: readonly string[]
  saved: ProcessingRouting
  setData: DashboardSetter
  workers: readonly ProcessingRegistryWorker[]
  readBlocked: boolean
}

export function useProcessingRoutingEditor({
  saved,
  setData,
  workers,
  readBlocked,
  availableTasks,
}: RoutingEditorOptions) {
  const base = useProcessingWorkerBase()
  const [edit, setEdit] = useState<{
    draft: ProcessingRouting
    base: ProcessingRouting
  } | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const draft =
    edit !== null && (edit.base === saved || isProcessingRoutingDirty(edit.draft, edit.base))
      ? edit.draft
      : buildProcessingRoutingPayload(saved)
  const dirty = isProcessingRoutingDirty(draft, saved)
  const disabled = saving || readBlocked

  function changeMode(task: ProcessingTask, mode: ProcessingRoutingMode) {
    setFeedback(null)
    setEdit({
      draft: withProcessingRoutingMode({ draft, task, mode }),
      base: saved,
    })
  }

  function changeWorker(task: ProcessingTask, workerId: string) {
    setFeedback(null)
    setEdit({
      draft: withProcessingRoutingWorker({ draft, task, workerId }),
      base: saved,
    })
  }

  function reset() {
    setEdit(null)
    setFeedback(null)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (disabled || !dirty) return
    const result = validateProcessingRoutingDraft({ draft, workers })
    if (typeof result === 'string') {
      setFeedback({ text: result, error: true })
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      const allowedTasks = new Set(availableTasks)
      const response = await apiFetch<unknown>(`${base}/processing/routing`, {
        method: 'PATCH',
        body: JSON.stringify({ routing: Object.fromEntries(Object.entries(result).filter(([task]) => allowedTasks.has(task))) }),
      })
      const parsed = parseProcessingRoutingResponse(response)
      if (parsed === null) {
        throw new Error('Could not confirm routing. Refresh to check the saved settings.')
      }
      setData((previous) =>
        previous === null
          ? previous
          : { ...previous, overview: { ...previous.overview, routing: parsed } },
      )
      setEdit(null)
      setFeedback({ text: 'Processing routing saved.' })
    } catch (reason) {
      setFeedback({
        text: errorMessage(
          reason,
          'Could not save processing routing. Refresh to check the current settings.',
        ),
        error: true,
      })
    } finally {
      setSaving(false)
    }
  }

  return {
    draft,
    dirty,
    feedback,
    saving,
    disabled,
    changeMode,
    changeWorker,
    reset,
    save,
  }
}

type RegistrationOptions = {
  availableTasks: readonly string[]
  reload: () => void
  readBlocked: boolean
  onSuccess: (value: Feedback) => void
}

const blankWorkerDraft = (): ProcessingWorkerDraft => ({ name: '', tasks: [], trusted: false })

export function useProcessingRegistration(options: RegistrationOptions) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<ProcessingWorkerDraft>(blankWorkerDraft)
  const [error, setError] = useState('')
  const token = useIssuedProcessingToken()
  const attempt = useProcessingRegistrationAttempt({ ...options, onToken: acceptToken })

  function reset(isOpen: boolean) {
    setOpen(isOpen)
    setError('')
    setDraft(blankWorkerDraft())
    attempt.clearFailure()
  }

  function acceptToken(value: IssuedToken) {
    reset(false)
    token.show(value)
  }

  function updateDraft(update: Partial<ProcessingWorkerDraft>) {
    setError('')
    setDraft((previous) => ({ ...previous, ...update }))
  }

  function toggleTask(task: ProcessingWorkerDraft['tasks'][number], checked: boolean) {
    const selected = new Set(draft.tasks)
    if (checked) selected.add(task)
    else selected.delete(task)
    const tasks = processingTasks.filter((candidate) => selected.has(candidate))
    updateDraft({ tasks })
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    const config = validateProcessingWorkerDraft(draft)
    if (typeof config === 'string') {
      setError(config)
      return
    }
    setError('')
    void attempt.register(config)
  }

  return {
    availableTasks: options.availableTasks,
    open,
    draft,
    error: attempt.failure || error,
    token,
    attempt,
    updateDraft,
    toggleTask,
    submit,
    openRegister: () => {
      if (!options.readBlocked) reset(true)
    },
    closeRegister: () => {
      if (!attempt.pending) reset(false)
    },
  }
}

type IssuedToken = { name: string; token: string }

function useProcessingRegistrationAttempt({
  reload,
  readBlocked,
  onSuccess,
  onToken,
}: RegistrationOptions & { onToken: (value: IssuedToken) => void }) {
  const base = useProcessingWorkerBase()
  const [phase, setPhase] = useState<'idle' | 'pending' | 'failed'>('idle')

  async function register(config: ProcessingWorkerConfig) {
    if (readBlocked || phase !== 'idle') return
    setPhase('pending')
    try {
      const registration = await apiFetch<unknown>(`${base}/processing`, {
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify(config),
      })
      if (!hasIssuedWorkerToken(registration)) throw new Error('Registration returned no token')
      onToken({ name: config.name, token: registration.token })
      onSuccess({ text: `${config.name} registered.` })
    } catch {
      setPhase('failed')
    } finally {
      reload()
    }
  }

  const failure =
    phase === 'failed'
      ? 'Could not confirm registration. Check the workers list before trying again. If a worker was created, revoke it before registering a replacement.'
      : ''
  return {
    pending: phase === 'pending',
    failure,
    register,
    clearFailure: () => setPhase('idle'),
  }
}

function useIssuedProcessingToken() {
  const [issued, setIssued] = useVisibleToken<IssuedToken>()
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')

  function show(value: IssuedToken | null) {
    setIssued(value)
    setCopyState('idle')
  }

  async function copy() {
    if (issued === null) return
    try {
      await navigator.clipboard.writeText(issued.token)
      setCopyState('copied')
    } catch {
      setCopyState('error')
    }
  }

  return { issued, copyState, show, copy }
}

type LifecycleOverview = Pick<
  ReturnType<typeof useProcessingDashboard>,
  'setData' | 'reload' | 'readBlocked'
>

export function useProcessingWorkerLifecycle(overview: LifecycleOverview) {
  const base = useProcessingWorkerBase()
  const { toast, notify } = useToast()
  const [workerFeedback, setWorkerFeedback] = useState<Feedback | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<ProcessingRegistryWorker | null>(null)
  const [revokeError, setRevokeError] = useState('')
  const [changingWorker, setChangingWorker] = useState<string | null>(null)

  function requestRevoke(worker: ProcessingRegistryWorker) {
    if (worker.id === BUILTIN_PROCESSING_WORKER_ID || worker.processing === null) return
    setWorkerFeedback(null)
    setRevokeError('')
    setRevokeTarget(worker)
  }

  function closeRevoke() {
    if (changingWorker !== null) return
    setRevokeError('')
    setRevokeTarget(null)
  }

  async function confirmRevoke() {
    if (revokeTarget === null || changingWorker !== null || overview.readBlocked) return
    const worker = revokeTarget
    setChangingWorker(worker.id)
    setRevokeError('')
    try {
      await apiFetch<void>(`${base}/processing/${encodeURIComponent(worker.id)}/revoke`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      overview.setData((previous) =>
        previous === null
          ? previous
          : {
              ...previous,
              registry: {
                ...previous.registry,
                workers: previous.registry.workers.map((candidate) =>
                  candidate.id === worker.id
                    ? { ...candidate, processing: null }
                    : candidate,
                ),
              },
            },
      )
      notify(`${worker.name} revoked.`)
      setRevokeTarget(null)
    } catch (reason) {
      setRevokeError(
        errorMessage(reason, 'Could not revoke worker. Refresh to check its current state.'),
      )
      overview.reload()
    } finally {
      setChangingWorker(null)
    }
  }

  return {
    workerFeedback,
    setWorkerFeedback,
    toast,
    changingWorker,
    revokeTarget,
    revokeError,
    requestRevoke,
    closeRevoke,
    confirmRevoke,
  }
}
