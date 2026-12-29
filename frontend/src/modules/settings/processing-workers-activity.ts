import {
  processingTasks,
  readOptionalTimestamp,
  readPlainRecord,
  readUniqueStrings,
} from './processing-workers.ts'
import {
  parseProcessingRoutingResponse,
  type ProcessingRouting,
} from './processing-workers-routing.ts'

export const PROCESSING_PROGRESS_MAX = 100
const PROCESSING_PROGRESS_MIN = 0
const MILLISECONDS_PER_SECOND = 1_000
const terminalStatuses = new Set([
  'completed',
  'approved',
  'rejected',
  'published',
  'succeeded',
  'failed',
  'cancelled',
  'canceled',
  'expired',
  'discarded',
  'deleted',
  'skipped',
])
const jobStatusLabels = new Map(
  Object.entries({
    queued: 'Queued',
    validating: 'Validating',
    review: 'Awaiting review',
    waiting: 'Waiting',
    claimed: 'Claimed',
    leased: 'In progress',
    processing: 'In progress',
    running: 'Running',
    completed: 'Completed',
    succeeded: 'Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    canceled: 'Cancelled',
    expired: 'Expired',
    skipped: 'Skipped',
  }),
)

export type ProcessingJob = {
  id: string
  task: string
  status: string
  workerId: string | null
  createdAt: string
  startedAt: string | null
  completedAt: string | null
  processingFinishedAt?: string | null
  progressPercent: number | null
  etaSeconds: number | null
  errorCode: string | null
}

export type ProcessingStat = {
  task: string
  completed: number
  failed: number
  averageSeconds: number | null
}

export type ProcessingOverview = {
  tasks: string[]
  routing: ProcessingRouting
  jobs: ProcessingJob[]
  stats: ProcessingStat[]
}

function readNullableProgress(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < PROCESSING_PROGRESS_MIN ||
    value > PROCESSING_PROGRESS_MAX
  ) {
    return null
  }
  return value
}

function readNullableSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

function readNonNegativeCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
}

function readOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

export function parseProcessingJob(value: unknown): ProcessingJob | null {
  const record = readPlainRecord(value)
  if (record === null) return null
  const id = readOptionalText(record.id)
  const task = readOptionalText(record.task)
  const status = readOptionalText(record.status)
  if (id === null || task === null || status === null) return null
  return {
    id,
    task,
    status,
    workerId: readOptionalText(record.workerId),
    createdAt: readOptionalTimestamp(record.createdAt) ?? '',
    startedAt: readOptionalTimestamp(record.startedAt),
    completedAt: readOptionalTimestamp(record.completedAt),
    ...(typeof record.processingFinishedAt === 'string' ? { processingFinishedAt: readOptionalTimestamp(record.processingFinishedAt) } : {}),
    progressPercent: readNullableProgress(record.progressPercent),
    etaSeconds: readNullableSeconds(record.etaSeconds),
    errorCode: readOptionalText(record.errorCode),
  }
}

function parseProcessingStat(value: unknown): ProcessingStat | null {
  const record = readPlainRecord(value)
  if (record === null) return null
  const task = readOptionalText(record.task)
  if (task === null) return null
  return {
    task,
    completed: readNonNegativeCount(record.completed),
    failed: readNonNegativeCount(record.failed),
    averageSeconds: readNullableSeconds(record.averageSeconds),
  }
}

export function parseProcessingOverviewResponse(value: unknown): ProcessingOverview | null {
  const record = readPlainRecord(value)
  if (record === null) return null
  const routing = parseProcessingRoutingResponse(record)
  if (routing === null) return null
  if (
    !Array.isArray(record.tasks) ||
    !Array.isArray(record.jobs) ||
    !Array.isArray(record.stats)
  ) {
    return null
  }
  const jobs = record.jobs
    .map(parseProcessingJob)
    .filter((job): job is ProcessingJob => job !== null)
  const stats = record.stats
    .map(parseProcessingStat)
    .filter((stat): stat is ProcessingStat => stat !== null)
  return {
    tasks: readUniqueStrings(record.tasks),
    routing,
    jobs,
    stats,
  }
}

export function processingJobStatusLabel(status: string, errorCode?: string | null): string {
  if (errorCode === 'RECOVERY_EXHAUSTED' && (status === 'skipped' || status === 'failed')) return 'Recovery failed'
  if (errorCode === 'INSUFFICIENT_SAVINGS' && status === 'skipped') return 'Original kept'
  return jobStatusLabels.get(status) ?? status
}

export function isProcessingJobActive(job: Pick<ProcessingJob, 'status'>): boolean {
  return !terminalStatuses.has(job.status)
}

export function isProcessingJobFailed(
  job: Pick<ProcessingJob, 'status' | 'errorCode'>,
): boolean {
  return job.status === 'failed' || job.errorCode !== null
}

export function processingActiveJobs(jobs: readonly ProcessingJob[]): ProcessingJob[] {
  return jobs.filter(isProcessingJobActive)
}

export function processingFailedJobs(jobs: readonly ProcessingJob[]): ProcessingJob[] {
  return jobs.filter(isProcessingJobFailed)
}

export function processingStatForTask(
  stats: readonly ProcessingStat[],
  task: string,
): ProcessingStat {
  return (
    stats.find((stat) => stat.task === task) ?? {
      task,
      completed: 0,
      failed: 0,
      averageSeconds: null,
    }
  )
}

export function processingStatsRows(stats: readonly ProcessingStat[]): ProcessingStat[] {
  const seen = new Set<string>()
  const rows = processingTasks.map((task) => {
    const stat = processingStatForTask(stats, task)
    seen.add(stat.task)
    return stat
  })
  for (const stat of stats) {
    if (seen.has(stat.task)) continue
    seen.add(stat.task)
    rows.push(stat)
  }
  return rows
}

export function processingStatsTotals(stats: readonly ProcessingStat[]): {
  completed: number
  failed: number
} {
  let completed = 0
  let failed = 0
  for (const stat of stats) {
    completed += stat.completed
    failed += stat.failed
  }
  return { completed, failed }
}

export function processingJobProgressPercent(
  job: Pick<ProcessingJob, 'progressPercent'>,
): number | null {
  return readNullableProgress(job.progressPercent)
}

export function processingJobEtaSeconds(
  job: Pick<ProcessingJob, 'etaSeconds'>,
): number | null {
  return readNullableSeconds(job.etaSeconds)
}

function timestampMilliseconds(value: string | null): number | null {
  if (typeof value !== 'string' || value === '') return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : null
}

export function processingJobElapsedSeconds(
  job: Pick<ProcessingJob, 'status' | 'startedAt' | 'completedAt' | 'processingFinishedAt'>,
  now = Date.now(),
): number | null {
  const startedAt = timestampMilliseconds(job.startedAt)
  if (startedAt === null) return null
  const completedAt = timestampMilliseconds(job.processingFinishedAt ?? job.completedAt)
  if (completedAt !== null) {
    if (completedAt < startedAt) return null
    return Math.floor((completedAt - startedAt) / MILLISECONDS_PER_SECOND)
  }
  if (!isProcessingJobActive(job) || !Number.isFinite(now) || now < startedAt) return null
  return Math.floor((now - startedAt) / MILLISECONDS_PER_SECOND)
}

export function recentWorkerStats(jobs: readonly ProcessingJob[]): ProcessingStat[] {
  const groups = new Map<string, { completed: number; failed: number; durations: number[] }>()
  for (const job of jobs) {
    const group = groups.get(job.task) ?? { completed: 0, failed: 0, durations: [] }
    if (job.status === 'failed') group.failed += 1
    if (job.status === 'completed') {
      group.completed += 1
      const duration = processingJobElapsedSeconds(job, Date.now())
      if (duration !== null) group.durations.push(duration)
    }
    groups.set(job.task, group)
  }
  return Array.from(groups, ([task, { completed, failed, durations }]) => ({
    task, completed, failed,
    averageSeconds: durations.length ? durations.reduce((sum, item) => sum + item, 0) / durations.length : null,
  }))
}
