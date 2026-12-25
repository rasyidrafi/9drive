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

const modelAgnosticTasks = ['image.classification', 'image.object_detection', 'image.ocr', 'image.caption'] as const satisfies readonly Task[]
export type ModelAgnosticTask = typeof modelAgnosticTasks[number]
const modelAgnosticTaskSet: ReadonlySet<Task> = new Set(modelAgnosticTasks)
/** Tasks enrolled and queued by task alone; the running worker supplies its concrete model ID and revision. */
export function isModelAgnosticTask(task: Task): task is ModelAgnosticTask {
  return modelAgnosticTaskSet.has(task)
}

export type Grant = { task: Task; modelId: string; modelRevision: string }
/** Task-only grant for any-model tasks: no model ID or revision, and no worker selection. */
export type TaskGrant = { task: ModelAgnosticTask }
export type ExactTarget = { workerId: string; grant: Grant; faceConsent?: true }
export type TaskTarget = { grant: TaskGrant }
export type Target = ExactTarget | TaskTarget
/** Exact targets carry an approved worker; task-only targets do not. */
export function isExactTarget(target: Target): target is ExactTarget {
  return 'workerId' in target
}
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
export type ClassificationChild = { label: string; score: number }
export type ClassificationLabel = { label: string; score: number; children?: ClassificationChild[] }
export type ClassificationResult = { taxonomyVersion: number; labels: ClassificationLabel[] }
export type ImageJob = {
  task: Task
  id: string
  fileId: string
  status: JobStatus
  attempt: number
  modelId: string
  modelRevision: string
  taxonomyVersion: number
  errorCode: string | null
  updatedAt: string
  result: ClassificationResult | null
}

export type ImageJobs = { counts: Record<JobStatus, number>; jobs: ImageJob[] }
/** Total classification labels shown in the hierarchical result (roots + children). */
export function classificationNodeCount(result: Pick<ClassificationResult, 'labels'>): number {
  return result.labels.reduce((count, root) => count + 1 + (root.children?.length ?? 0), 0)
}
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
/** Label a grant: show the actual model when one is bound, otherwise "any model" for task-only tasks. */
export function describeGrant(grant: { task: Task; modelId?: string; modelRevision?: string }): string {
  if (grant.modelId && grant.modelRevision) return `${taskNames[grant.task]} · ${grant.modelId} @ ${grant.modelRevision}`
  return isModelAgnosticTask(grant.task) ? `${taskNames[grant.task]} · any model` : taskNames[grant.task]
}
/** Label a stored job. A queued any-model job has empty model fields until a worker claims it. */
export const describeJob = describeGrant
/** Model segment for job rows, e.g. "Model X · Revision Y", without printing empty model strings. */
export function jobModelText(job: Pick<ImageJob, 'task' | 'modelId' | 'modelRevision'>): string {
  if (job.modelId && job.modelRevision) return `Model ${job.modelId} · Revision ${job.modelRevision}`
  return isModelAgnosticTask(job.task) ? 'Model assigned by the worker that runs it' : 'Model not recorded'
}
/** Any-model jobs may run on a different model next time, even when the finished run recorded one. */
export function reprocessDescription(job: Pick<ImageJob, 'task'>): string {
  return `This finished job will be queued again with the same task${isModelAgnosticTask(job.task) ? '' : ', model and revision'}.`
}
export function reprocessedFeedback(job: Pick<ImageJob, 'task'>): string {
  return isModelAgnosticTask(job.task)
    ? 'Job queued for reprocessing.'
    : 'Job queued for reprocessing with its original model and revision.'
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
    // Any-model grants enroll by task alone; the worker supplies its actual
    // model ID and revision on the worker host before it registers or runs.
    if (isModelAgnosticTask(task)) { grants.push({ task, modelId: '', modelRevision: '' }); continue }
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

/** Normalize a server policy into the editable draft: all six tasks, stable order. Any-model tasks carry no model fields. */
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
    if (isModelAgnosticTask(task)) return { task, enabled: row?.enabled === true, modelId: '', modelRevision: '' }
    return row ? { task, enabled: row.enabled === true, modelId: row.modelId ?? '', modelRevision: row.modelRevision ?? '' } : { task, enabled: false, modelId: '', modelRevision: '' }
  })
  return draft
}

/** Validate a policy draft and build the exact PUT payload. Any-model tasks always submit empty model fields; exact tasks may stay blank only while disabled. */
export function validatePolicyDraft(draft: AiPolicy): AiPolicy | string {
  const tasks: AiPolicyTask[] = []
  for (const task of taskOrder) {
    const row = draft.tasks.find((candidate) => candidate.task === task)
    const agnostic = isModelAgnosticTask(task)
    const modelId = agnostic ? '' : (row?.modelId ?? '').trim()
    const modelRevision = agnostic ? '' : (row?.modelRevision ?? '').trim()
    const enabled = row?.enabled === true
    if (!agnostic && enabled) {
      if (!modelPart.test(modelId) || !modelPart.test(modelRevision)) {
        return `${taskNames[task]} is enabled but needs a valid model ID and revision (1–96 letters, numbers, periods, underscores, slashes or hyphens, starting with a letter or number).`
      }
    } else if (!agnostic && ((modelId !== '' && !modelPart.test(modelId)) || (modelRevision !== '' && !modelPart.test(modelRevision)))) {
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

/** Whether an active worker can run a task: by task alone for any-model tasks, by exact model pairing for the rest. */
export function taskIsAvailable(task: Task, workers: readonly ImageWorker[] | null | undefined, modelId = '', modelRevision = ''): boolean {
  if (!workers) return false
  const exact = isModelAgnosticTask(task) ? null : { modelId: modelId.trim(), modelRevision: modelRevision.trim() }
  return workers.some((worker) => worker.status === 'active' && worker.grants.some((grant) =>
    grant.task === task && (!exact || (grant.modelId === exact.modelId && grant.modelRevision === exact.modelRevision))))
}

/** Exact-model tasks only: a preset just fills the existing modelId/modelRevision draft fields —
 *  the server still stores and matches plain strings, so Custom remains fully equivalent. */
export type ExactModelTask = 'image.embedding' | 'face.analysis'
export type ModelPreset = { value: string; label: string; modelId: string; modelRevision: string; meta: string; note?: string; warn?: string }
export const CUSTOM_MODEL_PRESET = '__custom'

// First entry per task is this repo's proven CPU example (worker/examples/real_models/grants.json).
// Hugging Face revisions are pinned to concrete commit SHAs — never "main": the worker, the
// approved grant and this policy must agree on the exact triple, and a moving branch would
// silently change the vector space. Presets fill text fields only; nothing is downloaded here,
// and the worker host still needs a plugin that dispatches on that exact triple.
export const modelPresets: Record<ExactModelTask, readonly ModelPreset[]> = {
  'image.embedding': [
    { value: 'clip32', label: 'CLIP ViT-B/32 — Xenova quantized ONNX (512-d)', modelId: 'xenova/clip-vit-base-patch32', modelRevision: 'quantized-6b7c52', meta: 'Default in this repo · CPU ONNX int8 · proven end-to-end in real_models', note: 'Smallest proven preset. Start here unless your worker already runs something else.' },
    { value: 'siglip2', label: 'SigLIP 2 Base patch16-256 — Google (768-d)', modelId: 'google/siglip2-base-patch16-256', modelRevision: '3f9f96cb90da5dbc758b01813f2f6f1aee24c1ab', meta: 'Open weights · multilingual · text + image search', note: 'Best open-weights default for image–text similarity in 2025–26 roundups. Heavier than CLIP B/32.' },
    { value: 'siglip', label: 'SigLIP Base patch16-224 — Google (768-d)', modelId: 'google/siglip-base-patch16-224', modelRevision: '7fd15f0689c79d79e38b1c2e2e2370a7bf2761ed', meta: 'Open weights · multilingual · sigmoid loss' },
    { value: 'clipl14', label: 'CLIP ViT-L/14 — OpenAI (768-d)', modelId: 'openai/clip-vit-large-patch14', modelRevision: '32bd64288804d66eefd0ccbe215aa642df71cc41', meta: 'Higher zero-shot quality · much heavier on CPU' },
    { value: 'openclip', label: 'OpenCLIP ViT-L/14 — LAION-2B (768-d)', modelId: 'laion/CLIP-ViT-L-14-laion2B-s32B-b82K', modelRevision: '1627032197142fbe2a7cfec626f4ced3ae60d07a', meta: 'Trained on open LAION-2B data · common self-hosted choice' },
    { value: 'dinov2b', label: 'DINOv2 Base — Meta (768-d, vision-only)', modelId: 'facebook/dinov2-base', modelRevision: 'f9e44c814b77203eaa57a6bdbbd535f21ede1415', meta: 'Image-to-image only · near-duplicates · no text search', note: 'No text tower. Best for duplicate / visual-similarity matching, not text queries.' },
    { value: 'dinov2s', label: 'DINOv2 Small — Meta (384-d, vision-only)', modelId: 'facebook/dinov2-small', modelRevision: 'ed25f3a31f01632728cabb09d1542f84ab7b0056', meta: 'Image-to-image only · lightest DINOv2' },
  ],
  'face.analysis': [
    { value: 'yunet-sface', label: 'YuNet + SFace — OpenCV Zoo (128-d)', modelId: 'opencv-zoo/yunet-sface', modelRevision: '2023mar-2021dec', meta: 'Default in this repo · Apache-2.0 · commercial-safe · proven in real_models', note: 'YuNet detector + SFace embedding. The only commercial-safe preset here.' },
    { value: 'buffalo_l', label: 'InsightFace buffalo_l — SCRFD + ArcFace (512-d)', modelId: 'insightface/buffalo_l', modelRevision: 'buffalo_l', meta: 'ONNX · ~326 MB pack · SCRFD-10GF + ArcFace R50', warn: 'Upstream buffalo weights are non-commercial research only. Don’t use for a paid service without upstream permission.' },
    { value: 'buffalo_s', label: 'InsightFace buffalo_s — SCRFD + MobileFaceNet (512-d)', modelId: 'insightface/buffalo_s', modelRevision: 'buffalo_s', meta: 'ONNX · ~159 MB pack · lighter CPU option', warn: 'Upstream buffalo weights are non-commercial research only.' },
  ],
}

/** Trimmed exact match used to derive the selector from the draft text (case-sensitive, like grants). */
export function findModelPreset(task: ExactModelTask, modelId: string, modelRevision: string): ModelPreset | undefined {
  const id = modelId.trim()
  const revision = modelRevision.trim()
  return modelPresets[task].find((preset) => preset.modelId === id && preset.modelRevision === revision)
}

/** Selector value for the current draft: the matching preset, Custom when any text is present, else blank. */
export function presetSelectValue(task: ExactModelTask, modelId: string, modelRevision: string): string {
  return findModelPreset(task, modelId, modelRevision)?.value
    ?? (modelId.trim() || modelRevision.trim() ? CUSTOM_MODEL_PRESET : '')
}

export function jobPath(id: string, action: string): string {
  return `${root}/jobs/${encodeURIComponent(id)}/${action}`
}

export function fileTasksPath(fileId: string): string {
  return `${root}/files/${encodeURIComponent(fileId)}/tasks`
}

const consentBody = (consent: { consent: true; faceConsent?: true }) => JSON.stringify(consent)

/** Manual/backfill body: exact tasks keep their approved worker and model pairing; any-model tasks send the task alone. */
function targetBody(target: Target) {
  if (!isExactTarget(target)) return { grant: { task: target.grant.task } }
  const body = { workerId: target.workerId, grant: target.grant }
  return target.faceConsent ? { ...body, faceConsent: true as const } : body
}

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
      method: 'POST', body: JSON.stringify({ ...targetBody(target), fileIds: [fileId] }),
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
      method: 'POST', body: JSON.stringify({ ...targetBody(target), cursor }), signal,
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
      if (!confirmed || active || progress.phase === 'complete' || (progress.target && JSON.stringify(progress.target) !== JSON.stringify(target))) return
      if (isExactTarget(target) && !target.workerId) return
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
