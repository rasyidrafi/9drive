import type { CompressionProfile, WorkerChoice } from '@/components/drive/compression-profiles'

export const compressionTasks = ['image.compress', 'video.compress'] as const
export type CompressionTask = (typeof compressionTasks)[number]

export const compressionTaskLabels: Record<CompressionTask, string> = {
  'image.compress': 'Image compression',
  'video.compress': 'Video compression',
}
const taskLabelsByName = new Map(Object.entries(compressionTaskLabels))

export function compressionTaskLabel(task: string): string {
  return taskLabelsByName.get(task) ?? task
}

export function formatCompressionTasks(tasks: readonly string[]): string {
  return tasks.length ? tasks.map(compressionTaskLabel).join(', ') : 'No compression tasks'
}

export const compressionStatuses = [
  'queued',
  'waiting',
  'leased',
  'validating',
  'review',
  'completed',
  'skipped',
  'discarded',
  'expired',
  'failed',
] as const
export type CompressionJobStatus = (typeof compressionStatuses)[number]

export const compressionStatusLabels: Record<CompressionJobStatus, string> = {
  queued: 'Queued',
  waiting: 'Waiting for worker',
  leased: 'In progress',
  validating: 'Verifying output',
  review: 'Review',
  completed: 'Completed',
  skipped: 'Skipped',
  discarded: 'Discarded',
  expired: 'Expired',
  failed: 'Failed',
}
const statusLabelsByName = new Map(Object.entries(compressionStatusLabels))

export function compressionStatusLabel(status: string): string {
  return statusLabelsByName.get(status) ?? status
}

export type CompressionMode = 'review' | 'replace'

export type CompressionPolicy = {
  replaceConfirmationRequired?: boolean
  preferences?: WorkerChoice[]
  automatic: boolean
  imageMiB: number
  videoMiB: number
  mode: CompressionMode
}

export type CompressionPolicyDraft = {
  preferences?: WorkerChoice[]
  automatic: boolean
  imageMiB: string
  videoMiB: string
  mode: CompressionMode
}

export function policyDraft(policy: CompressionPolicy): CompressionPolicyDraft {
  return {
    ...(policy.preferences ? { preferences: policy.preferences } : {}),
    automatic: policy.automatic,
    imageMiB: String(policy.imageMiB),
    videoMiB: String(policy.videoMiB),
    mode: policy.mode,
  }
}

const MAX_THRESHOLD_MIB = 2_147_483_647

function parseThreshold(value: string, label: string): number | string {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return `${label} threshold must be a positive whole number of MiB.`
  const threshold = Number(trimmed)
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > MAX_THRESHOLD_MIB) {
    return `${label} threshold must be between 1 and 2,147,483,647 MiB.`
  }
  return threshold
}

export function validatePolicyDraft(
  draft: Omit<CompressionPolicyDraft, 'mode'> & { mode: string },
): CompressionPolicy | string {
  if (draft.mode !== 'review' && draft.mode !== 'replace') return 'Choose a valid compression mode.'
  const imageMiB = parseThreshold(draft.imageMiB, 'Image')
  if (typeof imageMiB === 'string') return imageMiB
  const videoMiB = parseThreshold(draft.videoMiB, 'Video')
  if (typeof videoMiB === 'string') return videoMiB
  return { ...(draft.preferences ? { preferences: draft.preferences } : {}), automatic: draft.automatic, imageMiB, videoMiB, mode: draft.mode }
}

function sameThreshold(value: string, saved: number) {
  const trimmed = value.trim()
  return /^\d+$/.test(trimmed) && Number(trimmed) === saved
}

export function isPolicyDirty(draft: CompressionPolicyDraft, saved: CompressionPolicy): boolean {
  return (
    JSON.stringify(draft.preferences) !== JSON.stringify(saved.preferences) ||
    draft.automatic !== saved.automatic ||
    draft.mode !== saved.mode ||
    !sameThreshold(draft.imageMiB, saved.imageMiB) ||
    !sameThreshold(draft.videoMiB, saved.videoMiB)
  )
}

export type CompressionWorker = {
  profiles?: CompressionProfile[]
  id: string
  name: string
  tasks: string[]
  online: boolean
  paused: boolean
}

export const BUILTIN_COMPRESSION_WORKER_ID = 'builtin'

export type CompressionWorkerAction = 'pause' | 'resume' | 'revoke'

export const compressionWorkerActionLabels: Record<CompressionWorkerAction, string> = {
  pause: 'Pause',
  resume: 'Resume',
  revoke: 'Revoke',
}

export function compressionWorkerActions(
  worker: Pick<CompressionWorker, 'id' | 'paused'>,
): CompressionWorkerAction[] {
  if (worker.id === BUILTIN_COMPRESSION_WORKER_ID) return []
  return worker.paused ? ['resume', 'revoke'] : ['pause', 'revoke']
}

export type CompressionWorkerDraft = {
  name: string
  tasks: CompressionTask[]
}

export const MAX_COMPRESSION_WORKER_NAME_LENGTH = 80

export function validateCompressionWorkerDraft(
  draft: CompressionWorkerDraft,
): { name: string; tasks: CompressionTask[] } | string {
  const name = draft.name.trim()
  if (!name || name.length > MAX_COMPRESSION_WORKER_NAME_LENGTH)
    return 'Enter a worker name between 1 and 80 characters.'
  const requested = new Set(draft.tasks)
  const tasks = compressionTasks.filter((task) => requested.has(task))
  if (!tasks.length) return 'Choose at least one compression task.'
  return { name, tasks }
}

export function compressionWorkersForTask(
  workers: CompressionWorker[],
  task: CompressionTask,
): CompressionWorker[] {
  return workers.filter((worker) => worker.id !== BUILTIN_COMPRESSION_WORKER_ID && worker.online && !worker.paused && worker.tasks.includes(task))
}

export function compressionAvailabilityLabel(
  workers: CompressionWorker[],
  task: CompressionTask,
): string {
  const online = compressionWorkersForTask(workers, task)
  if (!online.length) return 'Waiting for worker'
  return `${online.length} external online`
}

export type CompressionJob = {
  id: string
  fileId: string
  name: string
  task: string
  status: string
  partialFrames?: number | null
  retainedCopy?: boolean
  mimeType: string
  outputMime: string | null
  originalBytes: string
  outputBytes: string | null
  expiresAt: string | null
  errorCode: string | null
  createdAt: string
  queuedAt?: string | null
  startedAt?: string | null
  processingFinishedAt?: string | null
  completedAt?: string | null
  stage?: 'download' | 'processing' | 'remuxing' | 'encoding' | 'hashing' | 'upload' | 'finishing'
  transferredBytes?: string
  bytesPerSecond?: number
  progressPercent?: number | null
  etaSeconds?: number | null
}

// WHY: Numbered history/review pages match the shared gallery pager size.
export const compressionPageSize = 40

export type CompressionOverview = {
  policy: CompressionPolicy
  workers: CompressionWorker[]
  jobs: CompressionJob[]
  nextCursor: string | null
  total?: number
  page?: number
  savedBytes: string
  savedImageBytes: string
  savedVideoBytes: string
  reviewCount: number
}

export function compressionListPath(
  options: { cursor?: string | null; page?: number; status?: string | null; task?: string | null } = {},
): string {
  const params = new URLSearchParams()
  if (typeof options.cursor === 'string' && options.cursor !== '')
    params.set('cursor', options.cursor)
  if (typeof options.status === 'string' && options.status !== '')
    params.set('status', options.status)
  if (typeof options.task === 'string' && options.task !== '')
    params.set('task', options.task)
  if (options.page !== undefined)
    params.set('page', String(options.page))
  const query = params.toString()
  return query ? `/compression?${query}` : '/compression'
}

export function mergeCompressionJobs(
  existing: CompressionJob[],
  incoming: CompressionJob[],
): CompressionJob[] {
  const seen = new Set(existing.map((job) => job.id))
  const merged = [...existing]
  for (const job of incoming) {
    if (seen.has(job.id)) continue
    seen.add(job.id)
    merged.push(job)
  }
  return merged
}

const ZERO_BYTES = 0n
const TENTHS_OF_PERCENT_PER_RATIO = 1000n
const TENTHS_PER_PERCENT = 10

function parseByteString(value: string | null): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null
  try {
    const bytes = BigInt(value.trim())
    return bytes >= ZERO_BYTES ? bytes : null
  } catch {
    return null
  }
}

export function compressionSavings(
  originalBytes: string,
  outputBytes: string | null,
): { bytes: bigint; percent: string } | null {
  if (outputBytes === null) return null
  const original = parseByteString(originalBytes)
  const output = parseByteString(outputBytes)
  if (original === null || output === null || original <= ZERO_BYTES) return null
  const bytes = original - output
  const percent = `${Number((bytes * TENTHS_OF_PERCENT_PER_RATIO) / original) / TENTHS_PER_PERCENT}%`
  return { bytes, percent }
}

const compressionDateFormatter = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeStyle: 'short',
})

export function formatCompressionDate(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '—'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? compressionDateFormatter.format(date) : '—'
}
