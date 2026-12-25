export const compressionTasks = ['image.compress', 'video.compress'] as const
export type CompressionTask = (typeof compressionTasks)[number]

export const compressionTaskLabels: Record<CompressionTask, string> = {
  'image.compress': 'Image compression',
  'video.compress': 'Video compression',
}

export function compressionTaskLabel(task: string): string {
  return compressionTaskLabels[task as CompressionTask] ?? task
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

export function compressionStatusLabel(status: string): string {
  return compressionStatusLabels[status as CompressionJobStatus] ?? status
}

export type CompressionMode = 'review' | 'replace'

export type CompressionPolicy = {
  automatic: boolean
  imageMiB: number
  videoMiB: number
  mode: CompressionMode
}

export type CompressionPolicyDraft = {
  automatic: boolean
  imageMiB: string
  videoMiB: string
  mode: CompressionMode
}

export function policyDraft(policy: CompressionPolicy): CompressionPolicyDraft {
  return {
    automatic: policy.automatic,
    imageMiB: String(policy.imageMiB),
    videoMiB: String(policy.videoMiB),
    mode: policy.mode,
  }
}

function parseThreshold(value: string, label: string): number | string {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return `${label} threshold must be a positive whole number of MiB.`
  const threshold = Number(trimmed)
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > 2147483647) {
    return `${label} threshold must be between 1 and 2,147,483,647 MiB.`
  }
  return threshold
}

export function validatePolicyDraft(draft: CompressionPolicyDraft): CompressionPolicy | string {
  if (draft.mode !== 'review' && draft.mode !== 'replace') return 'Choose a valid compression mode.'
  const imageMiB = parseThreshold(draft.imageMiB, 'Image')
  if (typeof imageMiB === 'string') return imageMiB
  const videoMiB = parseThreshold(draft.videoMiB, 'Video')
  if (typeof videoMiB === 'string') return videoMiB
  return { automatic: draft.automatic, imageMiB, videoMiB, mode: draft.mode }
}

function sameThreshold(value: string, saved: number) {
  const trimmed = value.trim()
  return /^\d+$/.test(trimmed) && Number(trimmed) === saved
}

export function isPolicyDirty(draft: CompressionPolicyDraft, saved: CompressionPolicy): boolean {
  return draft.automatic !== saved.automatic ||
    draft.mode !== saved.mode ||
    !sameThreshold(draft.imageMiB, saved.imageMiB) ||
    !sameThreshold(draft.videoMiB, saved.videoMiB)
}

export type CompressionWorker = {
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

export function compressionWorkerActions(worker: Pick<CompressionWorker, 'id' | 'paused'>): CompressionWorkerAction[] {
  if (worker.id === BUILTIN_COMPRESSION_WORKER_ID) return []
  return worker.paused ? ['resume', 'revoke'] : ['pause', 'revoke']
}

export type CompressionWorkerDraft = {
  name: string
  tasks: CompressionTask[]
}

export function validateCompressionWorkerDraft(draft: CompressionWorkerDraft): { name: string; tasks: CompressionTask[] } | string {
  const name = draft.name.trim()
  if (!name || name.length > 80) return 'Enter a worker name between 1 and 80 characters.'
  const tasks = compressionTasks.filter((task) => draft.tasks.includes(task))
  if (!tasks.length) return 'Choose at least one compression task.'
  return { name, tasks }
}

export function compressionWorkersForTask(workers: CompressionWorker[], task: CompressionTask): CompressionWorker[] {
  return workers.filter((worker) => worker.online && !worker.paused && worker.tasks.includes(task))
}

export function compressionAvailabilityLabel(workers: CompressionWorker[], task: CompressionTask): string {
  const online = compressionWorkersForTask(workers, task)
  if (!online.length) return 'Waiting for worker'
  const builtin = online.some((worker) => worker.id === BUILTIN_COMPRESSION_WORKER_ID)
  if (builtin && online.length === 1) return 'Built-in online'
  if (builtin) return `Built-in + ${online.length - 1} external online`
  return `${online.length} external online`
}

export type CompressionJob = {
  id: string
  fileId: string
  name: string
  task: string
  status: string
  mimeType: string
  outputMime: string | null
  originalBytes: string
  outputBytes: string | null
  expiresAt: string | null
  errorCode: string | null
  createdAt: string
}

export type CompressionOverview = {
  policy: CompressionPolicy
  workers: CompressionWorker[]
  jobs: CompressionJob[]
  nextCursor: string | null
  savedBytes: string
}

export function compressionListPath(options: { cursor?: string | null; status?: string | null } = {}): string {
  const params = new URLSearchParams()
  if (options.cursor) params.set('cursor', options.cursor)
  if (options.status) params.set('status', options.status)
  const query = params.toString()
  return query ? `/compression?${query}` : '/compression'
}

export function mergeCompressionJobs(existing: CompressionJob[], incoming: CompressionJob[]): CompressionJob[] {
  const seen = new Set(existing.map((job) => job.id))
  const merged = [...existing]
  for (const job of incoming) {
    if (seen.has(job.id)) continue
    seen.add(job.id)
    merged.push(job)
  }
  return merged
}

function parseByteString(value: string | null): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null
  try {
    const bytes = BigInt(value.trim())
    return bytes >= 0n ? bytes : null
  } catch {
    return null
  }
}

export function compressionSavings(originalBytes: string, outputBytes: string | null): { bytes: bigint; percent: string } | null {
  if (outputBytes === null) return null
  const original = parseByteString(originalBytes)
  const output = parseByteString(outputBytes)
  if (original === null || output === null || original <= 0n) return null
  const bytes = original - output
  const percent = `${Number((bytes * 1000n) / original) / 10}%`
  return { bytes, percent }
}

const compressionDateFormatter = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

export function formatCompressionDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? compressionDateFormatter.format(date) : '—'
}
