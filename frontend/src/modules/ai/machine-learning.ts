import { isExactTarget, isModelAgnosticTask, sameRunTarget, taskNames, type AiPolicy, type ErasePreview, type ImageWorker, type PolicyInput, type Profiles, type ProfileStatus, type ProfileUpdate, type Target, type Task, type WorkerAction, type WorkerConfig } from './machine-learning-workers.ts'
import { builtinRequests } from './machine-learning-cloud.ts'

export {
  isExactTarget, isModelAgnosticTask, taskNames, taskOrder, validateWorkerDraft, workerActions,
  policyDraft, validatePolicyDraft, isPolicyDirty, profileCanRun, grantsMatch, sameRunTarget, runChoices, registeredForTask,
  type WorkerStatus, type WorkerAction, type Task, type ModelAgnosticTask, type Grant, type TaskGrant,
  type ExactTarget, type TaskTarget, type Target, type ImageWorker, type AiPolicyTask, type AiPolicy,
  type DraftGrant, type WorkerDraft, type ExactModelTask, type RunChoice, type AiProfile, type Profiles,
} from './machine-learning-workers.ts'
export {
  cloudCronPresets, defaultCloudCron, cloudProviderKey, cloudProviderLabel, cloudProviderDescription,
  isRetiredCloudModel, cloudModelNotice, cloudModelKey, findCloudModel, cloudModelFields,
  cloudFieldKey, cloudFieldLabel, cloudCredentialLabel, buildCloudConfig,
  type BuiltinWorker, type Builtins, type CloudModel, type CloudConfig, type CloudConfigInput, type CloudDraftValues,
} from './machine-learning-cloud.ts'

export type JobStatus = 'queued' | 'leased' | 'completed' | 'failed' | 'cancelled' | 'deleted'
export type ClassificationChild = { label: string; score: number }
export type ClassificationLabel = { label: string; score: number; children?: ClassificationChild[] }
export type ClassificationResult = { taxonomyVersion: number; labels: ClassificationLabel[] }
export type ImageJob = {
  isVideo: boolean
  task: Task
  id: string
  profileId: string | null
  resultId: string | null
  fileId: string
  status: JobStatus
  attempt: number
  modelId: string
  modelRevision: string
  taxonomyVersion: number
  errorCode: string | null
  updatedAt: string
  published: (Pick<ImageJob, 'modelId' | 'modelRevision' | 'taxonomyVersion'> & { completedAt: string }) | null
  delay: { reason: 'compression' | 'review'; deadline: string } | null
}

export type ImageJobs = { counts: Record<JobStatus, number>; jobs: ImageJob[] }
export function classificationNodeCount(result: Pick<ClassificationResult, 'labels'>): number {
  return result.labels.reduce((count, root) => count + 1 + (root.children?.length ?? 0), 0)
}
export const faceDisclosure = 'Face locations and biometric vectors are stored privately until you delete the result or permanently delete the file.'
export const jobStatusLabels: Record<JobStatus, string> = {
  queued: 'Queued', leased: 'In progress', completed: 'Completed', failed: 'Failed',
  cancelled: 'Cancelled', deleted: 'Result deleted',
}
export function jobStatusText(job: Pick<ImageJob, 'status' | 'delay'>, now = Date.now()): string {
  return job.status === 'queued' && job.delay && Date.parse(job.delay.deadline) > now ? 'Delayed' : jobStatusLabels[job.status]
}
const millisecondsPerMinute = 60_000
export function delayDescription(job: Pick<ImageJob, 'status' | 'delay'>, now = Date.now()): string | null {
  if (jobStatusText(job, now) !== 'Delayed' || !job.delay) return null
  const minutes = Math.max(1, Math.ceil((Date.parse(job.delay.deadline) - now) / millisecondsPerMinute))
  return `Waiting for ${job.delay.reason === 'review' ? 'compression review' : 'compression'} · up to ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} remaining`
}
export type JobAction = 'retry' | 'cancel' | 'reprocess' | 'deleteResult'
export function jobActions(status: JobStatus): JobAction[] {
  switch (status) {
    case 'leased': return []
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
export function describeGrant(grant: { task: Task; modelId?: string; modelRevision?: string }): string {
  if (Boolean(grant.modelId) && Boolean(grant.modelRevision)) return `${taskNames[grant.task]} · ${grant.modelId} @ ${grant.modelRevision}`
  return isModelAgnosticTask(grant.task) ? `${taskNames[grant.task]} · any model` : taskNames[grant.task]
}
// WHY: Queued any-model jobs lack a concrete model until claimed, just like task-only grants.
export const describeJob = describeGrant
export function jobModelText(job: Pick<ImageJob, 'task' | 'modelId' | 'modelRevision'>): string {
  if (job.modelId && job.modelRevision) return `Model ${job.modelId} · Revision ${job.modelRevision}`
  return isModelAgnosticTask(job.task) ? 'Model assigned by the worker that runs it' : 'Model not recorded'
}

export function publishedModelText({ task, published }: Pick<ImageJob, 'task' | 'published'>): string | null {
  return published ? jobModelText({ task, ...published }) : null
}
// WHY: The worker that claims an any-model rerun may use a different model.
export function reprocessDescription(job: Pick<ImageJob, 'task' | 'resultId'>): string {
  const scope = isModelAgnosticTask(job.task) ? 'task' : 'profile'
  return job.resultId === null ? `This queues another run for the same ${scope}.`
    : `This queues another run for the same ${scope}. The published result stays visible until a replacement succeeds.${job.task === 'face.analysis' ? ' Replacing it can invalidate People decisions based on this result.' : ''}`
}
export function reprocessedFeedback(job: Pick<ImageJob, 'task'>): string {
  return isModelAgnosticTask(job.task)
    ? 'Job queued for reprocessing.'
    : 'Job queued for reprocessing with its original model and revision.'
}
type BackfillBatch = { queued: number; skipped?: number; failed?: number; nextCursor: string | null }

const root = '/system/ai'

export function jobPath(id: string, action: string): string {
  return `${root}/jobs/${encodeURIComponent(id)}/${action}`
}

type Replacement = { consent: true; faceConsent?: true; videoFaceConsent?: true; expectedResultId: string | null; confirmReplace: boolean }
const profilePath = (id: string) => `${root}/profiles/${encodeURIComponent(id)}`

// WHY: Task-only grants defer model selection; exact grants must retain the approved worker and pairing.
function targetBody(target: Target) {
  if (!isExactTarget(target)) return { grant: { task: target.grant.task } }
  const body = { workerId: target.workerId, grant: target.grant }
  if (!target.faceConsent || target.grant.task !== 'face.analysis') return body
  return { ...body, faceConsent: true, videoFaceConsent: target.videoFaceConsent === true ? true : undefined }
}

export function createMachineLearningApi(fetchJson: <T>(path: string, options?: RequestInit) => Promise<T>) {
  return {
    workers: (signal: AbortSignal, external = false) => fetchJson<{ workers: ImageWorker[] }>(`${root}/workers${external ? '?external=true' : ''}`, { signal, cache: 'no-store' }),
    externalWorkers: (signal: AbortSignal) => fetchJson<{ workers: ImageWorker[] }>(`${root}/workers?external=true`, { signal, cache: 'no-store' }),
    routing: (signal: AbortSignal) => fetchJson<unknown>(`${root}/routing`, { signal, cache: 'no-store' }),
    saveRouting: (routing: unknown) => fetchJson<unknown>(`${root}/routing`, {
      method: 'PATCH', cache: 'no-store', body: JSON.stringify({ routing }),
    }),
    ...builtinRequests(root, fetchJson),
    register: (config: WorkerConfig, signal: AbortSignal) => fetchJson<{ worker: ImageWorker; enrollmentToken: string }>(`${root}/workers`, {
      method: 'POST', cache: 'no-store', body: JSON.stringify(config), signal,
    }),
    changeWorker: (id: string, status: WorkerAction) => fetchJson<{ worker: ImageWorker }>(`${root}/workers/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify({ status }),
    }),
    recentImages: (signal: AbortSignal) => fetchJson<{ files: { id: string; name: string; galleryAt: string }[] }>(
      '/gallery?kind=photo&limit=20', { signal, cache: 'no-store' }),
    recentVideos: (signal: AbortSignal) => fetchJson<{ files: { id: string; name: string; galleryAt: string }[] }>(
      '/gallery?kind=video&limit=20', { signal, cache: 'no-store' }),
    enqueueImage: (target: Target, fileId: string) => fetchJson<{ queued: number }>(`${root}/jobs`, {
      method: 'POST', body: JSON.stringify({ ...targetBody(target), fileIds: [fileId] }),
    }),
    jobs: (signal: AbortSignal) => fetchJson<ImageJobs>(`${root}/jobs`, { signal, cache: 'no-store' }),
    profiles: (signal: AbortSignal) => fetchJson<Profiles>(`${root}/profiles`, { signal, cache: 'no-store' }),
    profileStatus: (id: string, signal: AbortSignal) => fetchJson<ProfileStatus>(`${profilePath(id)}/status`, { signal, cache: 'no-store' }),
    updateProfile: (id: string, update: ProfileUpdate) => fetchJson<unknown>(profilePath(id), {
      method: 'PUT', cache: 'no-store', body: JSON.stringify(update),
    }),
    previewProfileErase: (id: string, signal: AbortSignal) => fetchJson<ErasePreview>(`${profilePath(id)}/erase-preview`, {
      method: 'POST', cache: 'no-store', body: JSON.stringify({}), signal,
    }),
    eraseProfile: (id: string, token: string) => fetchJson<unknown>(`${profilePath(id)}/erase`, {
      method: 'POST', cache: 'no-store', body: JSON.stringify({ token }),
    }),
    policy: (signal: AbortSignal) => fetchJson<AiPolicy>(`${root}/policy`, { signal, cache: 'no-store' }),
    savePolicy: (input: PolicyInput) => fetchJson<AiPolicy>(`${root}/policy`, {
      method: 'PUT', cache: 'no-store', body: JSON.stringify(input),
    }),
    cancelJob: (id: string) => fetchJson<{ status: 'cancelled' }>(jobPath(id, 'cancel'), {
      method: 'POST', body: JSON.stringify({}),
    }),
    retry: (id: string, { faceConsent, videoFaceConsent }: { faceConsent?: true; videoFaceConsent?: true } = {}) => fetchJson<{ queued: number }>(jobPath(id, 'retry'), {
      method: 'POST', body: faceConsent ? JSON.stringify({ faceConsent, videoFaceConsent }) : JSON.stringify({}),
    }),
    reprocess: (id: string, replacement: Replacement) => fetchJson<{ queued: number }>(jobPath(id, 'reprocess'), {
      method: 'POST', body: JSON.stringify({ ...replacement, expectedResultId: replacement.expectedResultId ?? undefined }),
    }),
    deleteResult: (id: string) => fetchJson<{ status: 'deleted' }>(`${root}/jobs/${encodeURIComponent(id)}/result`, {
      method: 'DELETE',
    }),
    backfill: (target: Target, { cursor, signal }: { cursor?: string; signal: AbortSignal }) => fetchJson<BackfillBatch>(`${root}/backfill`, {
      method: 'POST', body: JSON.stringify({ ...targetBody(target), cursor }), signal,
    }),
  }
}

type BackfillPhase = 'idle' | 'running' | 'pausing' | 'paused' | 'complete' | 'failed'
type BackfillProgress = { phase: BackfillPhase; target: Target | null; queued: number; skipped: number; failed: number; batches: number }
const idle: BackfillProgress = { phase: 'idle', target: null, queued: 0, skipped: 0, failed: 0, batches: 0 }

const backfillBatchLimit = 100
const backfillBatchIntervalMs = 250

function isValidBatch({ queued, nextCursor }: BackfillBatch, cursor: string | undefined): boolean {
  return Number.isInteger(queued) && queued >= 0 && queued <= backfillBatchLimit
    && (nextCursor === null || (typeof nextCursor === 'string' && nextCursor !== '' && nextCursor !== cursor))
}

function canResume(progress: BackfillProgress, target: Target): boolean {
  return progress.phase !== 'complete' && (!isExactTarget(target) || Boolean(target.workerId))
    && (progress.target === null || (sameRunTarget(progress.target, target) && sameConsent(progress.target, target)))
}

function sameConsent(left: Target, right: Target): boolean {
  if (!isExactTarget(left) || !isExactTarget(right)) return true
  return left.faceConsent === right.faceConsent && left.videoFaceConsent === right.videoFaceConsent
}

type BackfillRequest = ReturnType<typeof createMachineLearningApi>['backfill']

class BackfillState {
  progress = idle
  cursor: string | undefined
  active: AbortController | undefined
  readonly listeners = new Set<() => void>()

  publish(next: BackfillProgress) {
    this.progress = next
    for (const listener of this.listeners) listener()
  }

  reset() {
    if (this.active) return
    this.cursor = undefined
    this.publish(idle)
  }

  finish(phase: BackfillPhase) {
    this.active = undefined
    this.publish({ ...this.progress, phase })
  }

  isRunning(controller: AbortController) {
    return this.active === controller && this.progress.phase === 'running'
  }

  acceptBatch({ queued, skipped = 0, failed = 0, nextCursor }: BackfillBatch) {
    if (!isValidBatch({ queued, nextCursor }, this.cursor)) return this.finish('failed')
    this.cursor = nextCursor ?? undefined
    this.publish({ ...this.progress, queued: this.progress.queued + queued, skipped: this.progress.skipped + skipped, failed: this.progress.failed + failed, batches: this.progress.batches + 1 })
    if (nextCursor === null) this.finish('complete')
  }

  async drain(target: Target, { enqueue, yieldBetweenBatches }: { enqueue: BackfillRequest; yieldBetweenBatches: () => Promise<void> }) {
    const controller = new AbortController()
    this.active = controller
    this.publish({ ...this.progress, target, phase: 'running' })
    try {
      while (this.isRunning(controller)) {
        // WHY: The next request needs this batch’s acknowledged cursor; pause also drains this batch only.
        const batch = await enqueue(target, { cursor: this.cursor, signal: controller.signal })
        if (this.active !== controller) return
        this.acceptBatch(batch)
        if (this.isRunning(controller)) await yieldBetweenBatches()
      }
      if (this.active === controller) this.finish('paused')
    } catch {
      if (this.active === controller) this.finish('failed')
    }
  }
}

export function createBackfillRunner(
  enqueue: BackfillRequest,
  yieldBetweenBatches: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, backfillBatchIntervalMs)),
) {
  const state = new BackfillState()
  return {
    subscribe(this: void, listener: () => void) {
      state.listeners.add(listener)
      return () => { state.listeners.delete(listener) }
    },
    getSnapshot: () => state.progress,
    async run(target: Target, confirmed: boolean) {
      if (!confirmed || state.active || !canResume(state.progress, target)) return
      await state.drain(target, { enqueue, yieldBetweenBatches })
    },
    // WHY: Pausing drains the in-flight batch so its acknowledged cursor is retained.
    pause(this: void) {
      if (state.progress.phase === 'running') state.publish({ ...state.progress, phase: 'pausing' })
    },
    reset: () => state.reset(),
    cancel() {
      state.active?.abort()
      state.active = undefined
      state.reset()
    },
  }
}
