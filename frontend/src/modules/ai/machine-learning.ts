export type WorkerStatus = 'pending' | 'active' | 'paused' | 'revoked'
export type WorkerAction = Exclude<WorkerStatus, 'pending'>
export const taskNames = {
  'image.classification': 'Image classification',
  'image.embedding': 'Image embedding',
  'image.object_detection': 'Object detection',
  'image.ocr': 'Text recognition (OCR)',
  'image.caption': 'Image caption',
  'face.analysis': 'Face analysis',
}
export type Task = keyof typeof taskNames

export type Grant = { task: Task; modelId: string; modelRevision: string }
export type Target = { workerId: string; grant: Grant; faceConsent?: true }
export type ImageWorker = {
  grants: Grant[]
  id: string
  name: string
  status: WorkerStatus
  maxConcurrency: number
  lastSeenAt: string | null
  createdAt: string
  enrollmentExpiresAt: string | null
}

export type JobStatus = 'queued' | 'leased' | 'completed' | 'failed' | 'cancelled' | 'deleted'
export type FileTaskStatus = JobStatus | 'not_started'
export type ImageJob = {
  task: Task
  id: string
  fileId: string
  status: JobStatus
  attempt: number
  modelId: string
  modelRevision: string
  errorCode: string | null
  updatedAt: string
  result: { labels: { label: string; score: number }[] } | null
}

export type ImageJobs = { counts: Record<JobStatus, number>; jobs: ImageJob[] }
export type FileTask = { task: Task; status: FileTaskStatus; jobs: ImageJob[] }
export type FileTasks = { tasks: FileTask[] }
export type AiPolicyTask = { task: Task; enabled: boolean; modelId: string; modelRevision: string }
export type AiPolicy = { consent: boolean; faceConsent: boolean; tasks: AiPolicyTask[] }
export const taskOrder = Object.keys(taskNames) as Task[]
export const faceDisclosure = 'Face locations and biometric vectors are stored privately until you delete the result or permanently delete the image.'
export const jobStatusLabels: Record<FileTaskStatus, string> = {
  queued: 'Queued', leased: 'In progress', completed: 'Completed', failed: 'Failed',
  cancelled: 'Cancelled', deleted: 'Result deleted', not_started: 'Not started',
}
export type JobAction = 'retry' | 'cancel' | 'reprocess' | 'deleteResult'
/** Actions the server accepts for a job in this status (Phase 2 D lifecycle). */
export function jobActions(status: JobStatus): JobAction[] {
  switch (status) {
    case 'queued': return ['cancel']
    case 'failed': return ['retry', 'reprocess']
    case 'completed': return ['reprocess', 'deleteResult']
    case 'cancelled':
    case 'deleted': return ['reprocess']
    default: return []
  }
}
const workerErrors = new Map([
  ['UNSUPPORTED', 'The worker does not support this image.'],
  ['INVALID_INPUT', 'The worker could not read the image preview.'],
  ['TEMPORARY', 'A temporary processing error occurred.'],
  ['INFERENCE_FAILED', 'The worker could not process the preview.'],
  ['LEASE_EXPIRED', 'The worker did not finish the job in time.'],
  ['WORKER_PAUSED', 'The worker was paused before the job could finish.'],
  ['WORKER_REVOKED', 'The worker was revoked before the job could finish.'],
  ['AUTOMATION_DISABLED', 'Automatic processing was turned off before this job ran.'],
])
export function workerErrorText(code: string | null): string {
  return workerErrors.get(code ?? '') ?? 'Image processing did not complete.'
}
/** Show all six tasks in a stable order, filling gaps the server did not return. */
export function mergeFileTasks(tasks: FileTask[] | null | undefined): FileTask[] {
  const byTask = new Map<Task, FileTask>()
  for (const entry of tasks ?? []) {
    if (entry && Object.hasOwn(taskNames, entry.task) && !byTask.has(entry.task)) byTask.set(entry.task, entry)
  }
  return taskOrder.map((task) => byTask.get(task) ?? { task, status: 'not_started', jobs: [] })
}
const modelPart = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/
export type DraftGrant = Omit<Grant, 'task'> & { task: Task | '' }
export type WorkerDraft = { name: string; grants: DraftGrant[]; maxConcurrency: string }
type WorkerConfig = { name: string; grants: Grant[]; maxConcurrency: number; faceConsent?: true }
type BackfillBatch = { queued: number; nextCursor: string | null }

export function validateWorkerDraft(draft: WorkerDraft): WorkerConfig | string {
  const name = draft.name.trim()
  const maxConcurrency = Number(draft.maxConcurrency)
  if (!name || name.length > 80) return 'Enter a worker name between 1 and 80 characters.'
  if (!draft.grants.length || draft.grants.length > 32) return 'Add between one and 32 task grants.'
  const grants: Grant[] = []
  for (const { task, modelId, modelRevision } of draft.grants) {
    if (!task || !Object.hasOwn(taskNames, task)) return 'Choose a task for each grant.'
    if (!modelPart.test(modelId) || !modelPart.test(modelRevision)) {
      return 'Model ID and revision must start with a letter or number and use no more than 96 letters, numbers, periods, underscores, slashes, or hyphens.'
    }
    grants.push({ task, modelId, modelRevision })
  }
  if (new Set(grants.map(grant => JSON.stringify(grant))).size !== grants.length) return 'Remove duplicate grants.'
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 8) {
    return 'Enter a concurrency limit from 1 to 8.'
  }
  return { name, grants, maxConcurrency }
}

export function workerActions(status: WorkerStatus): WorkerAction[] {
  if (status === 'active') return ['paused', 'revoked']
  if (status === 'paused') return ['active', 'revoked']
  if (status === 'pending') return ['revoked']
  return []
}

const root = '/system/ai'

export function defaultPolicyDraft(): AiPolicy {
  return { consent: false, faceConsent: false, tasks: taskOrder.map((task) => ({ task, enabled: false, modelId: '', modelRevision: '' })) }
}

/** Normalize a server policy into the editable draft: all six tasks, stable order, trimmed model fields. */
export function policyDraft(policy: AiPolicy | null | undefined): AiPolicy {
  const byTask = new Map<Task, AiPolicyTask>()
  for (const row of policy?.tasks ?? []) {
    if (row && Object.hasOwn(taskNames, row.task) && !byTask.has(row.task)) byTask.set(row.task, row)
  }
  const draft = defaultPolicyDraft()
  draft.consent = policy?.consent === true
  draft.faceConsent = policy?.faceConsent === true
  draft.tasks = taskOrder.map((task) => {
    const row = byTask.get(task)
    return row ? { task, enabled: row.enabled === true, modelId: row.modelId ?? '', modelRevision: row.modelRevision ?? '' } : { task, enabled: false, modelId: '', modelRevision: '' }
  })
  return draft
}

/** Validate a policy draft and build the exact PUT payload. Blank models are allowed only while a task is disabled. */
export function validatePolicyDraft(draft: AiPolicy): AiPolicy | string {
  const tasks: AiPolicyTask[] = []
  for (const task of taskOrder) {
    const row = draft.tasks.find((candidate) => candidate.task === task)
    const modelId = (row?.modelId ?? '').trim()
    const modelRevision = (row?.modelRevision ?? '').trim()
    const enabled = row?.enabled === true
    if (enabled) {
      if (!modelPart.test(modelId) || !modelPart.test(modelRevision)) {
        return `${taskNames[task]} is enabled but needs a valid model ID and revision (1–96 letters, numbers, periods, underscores, slashes or hyphens, starting with a letter or number).`
      }
    } else if ((modelId !== '' && !modelPart.test(modelId)) || (modelRevision !== '' && !modelPart.test(modelRevision))) {
      return `${taskNames[task]} has an invalid model ID or revision. Correct it or clear both fields.`
    }
    tasks.push({ task, enabled, modelId, modelRevision })
  }
  const faceEnabled = tasks.some((row) => row.task === 'face.analysis' && row.enabled)
  return {
    consent: draft.consent === true,
    faceConsent: draft.consent === true && draft.faceConsent === true && faceEnabled,
    tasks,
  }
}

export function isPolicyDirty(draft: AiPolicy, saved: AiPolicy): boolean {
  return JSON.stringify(policyDraft(draft)) !== JSON.stringify(policyDraft(saved))
}

export function jobPath(id: string, action: string): string {
  return `${root}/jobs/${encodeURIComponent(id)}/${action}`
}

export function fileTasksPath(fileId: string): string {
  return `${root}/files/${encodeURIComponent(fileId)}/tasks`
}

const consentBody = (consent: { consent: true; faceConsent?: true }) => JSON.stringify(consent)

export function createMachineLearningApi(fetchJson: <T>(path: string, options?: RequestInit) => Promise<T>) {
  return {
    workers: (signal: AbortSignal) => fetchJson<{ workers: ImageWorker[] }>(`${root}/workers`, { signal, cache: 'no-store' }),
    register: (config: WorkerConfig, signal: AbortSignal) => fetchJson<{ worker: ImageWorker; enrollmentToken: string }>(`${root}/workers`, {
      method: 'POST', cache: 'no-store', body: JSON.stringify(config), signal,
    }),
    changeWorker: (id: string, status: WorkerAction) => fetchJson<{ worker: ImageWorker }>(`${root}/workers/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify({ status }),
    }),
    recentImages: (signal: AbortSignal) => fetchJson<{ files: { id: string; name: string; galleryAt: string }[] }>(
      '/gallery?kind=photo&limit=20', { signal, cache: 'no-store' }),
    enqueueImage: (target: Target, fileId: string) => fetchJson<{ queued: number }>(`${root}/jobs`, {
      method: 'POST', body: JSON.stringify({ ...target, fileIds: [fileId] }),
    }),
    jobs: (signal: AbortSignal) => fetchJson<ImageJobs>(`${root}/jobs`, { signal, cache: 'no-store' }),
    policy: (signal: AbortSignal) => fetchJson<AiPolicy>(`${root}/policy`, { signal, cache: 'no-store' }),
    savePolicy: (policy: AiPolicy) => fetchJson<AiPolicy>(`${root}/policy`, {
      method: 'PUT', cache: 'no-store', body: JSON.stringify(policy),
    }),
    fileTasks: (fileId: string, signal: AbortSignal) => fetchJson<FileTasks>(fileTasksPath(fileId), { signal, cache: 'no-store' }),
    cancelJob: (id: string) => fetchJson<{ status: 'cancelled' }>(jobPath(id, 'cancel'), {
      method: 'POST', body: JSON.stringify({}),
    }),
    retry: (id: string, faceConsent?: true) => fetchJson<{ queued: number }>(jobPath(id, 'retry'), {
      method: 'POST', body: faceConsent ? JSON.stringify({ faceConsent }) : JSON.stringify({}),
    }),
    reprocess: (id: string, consent: { consent: true; faceConsent?: true }) => fetchJson<{ queued: number }>(jobPath(id, 'reprocess'), {
      method: 'POST', body: consentBody(consent),
    }),
    deleteResult: (id: string) => fetchJson<{ status: 'deleted' }>(`${root}/jobs/${encodeURIComponent(id)}/result`, {
      method: 'DELETE',
    }),
    backfill: (target: Target, cursor: string | undefined, signal: AbortSignal) => fetchJson<BackfillBatch>(`${root}/backfill`, {
      method: 'POST', body: JSON.stringify({ ...target, cursor }), signal,
    }),
  }
}

type BackfillPhase = 'idle' | 'running' | 'pausing' | 'paused' | 'complete' | 'failed'
type BackfillProgress = { phase: BackfillPhase; target: Target | null; queued: number; batches: number }
const idle: BackfillProgress = { phase: 'idle', target: null, queued: 0, batches: 0 }

/** Only explicit runs write to the queue. Pause drains the one in-flight batch so its acknowledged cursor is retained. */
export function createBackfillRunner(
  enqueue: ReturnType<typeof createMachineLearningApi>['backfill'],
  yieldBetweenBatches: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 250)),
) {
  let progress = idle
  let cursor: string | undefined
  let active: AbortController | undefined
  const listeners = new Set<() => void>()

  function publish(next: BackfillProgress) {
    progress = next
    for (const listener of listeners) listener()
  }

  function reset() {
    if (active) return
    cursor = undefined
    publish(idle)
  }

  function finish(phase: BackfillPhase) {
    active = undefined
    publish({ ...progress, phase })
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => progress,
    async run(target: Target, confirmed: boolean) {
      if (!confirmed || !target.workerId || active || progress.phase === 'complete' || (progress.target && JSON.stringify(progress.target) !== JSON.stringify(target))) return
      const controller = new AbortController()
      active = controller
      publish({ ...progress, target, phase: 'running' })

      try {
        while (active === controller && progress.phase === 'running') {
          const { queued, nextCursor } = await enqueue(target, cursor, controller.signal)
          if (active !== controller) return
          if (!Number.isInteger(queued) || queued < 0 || queued > 100 ||
              (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor || nextCursor === cursor))) {
            finish('failed')
            return
          }
          cursor = nextCursor ?? undefined
          publish({ ...progress, queued: progress.queued + queued, batches: progress.batches + 1 })
          if (nextCursor === null) { finish('complete'); return }
          if (progress.phase === 'running') await yieldBetweenBatches()
        }
        if (active === controller) finish('paused')
      } catch {
        if (active === controller) finish('failed')
      }
    },
    pause() {
      if (progress.phase === 'running') publish({ ...progress, phase: 'pausing' })
    },
    reset,
    cancel() {
      active?.abort()
      active = undefined
      reset()
    },
  }
}
