import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import {
  parseProcessingRoutingRecord,
  parseStoredRoutingRecord,
  resolveProcessingRouting,
  type ProcessingRoutingMap,
} from './processing-admin-routing.js'

const JOB_LIMIT = 50
const STATS_LIMIT = 500
const MILLISECONDS_PER_SECOND = 1000
const COMPLETED_STATUS = 'completed'
const FAILED_STATUS = 'failed'
const FINISHED_STATUSES = [COMPLETED_STATUS, FAILED_STATUS] as const

const jobSelect = {
  id: true,
  task: true,
  status: true,
  workerId: true,
  createdAt: true,
  queuedAt: true,
  processingFinishedAt: true,
  startedAt: true,
  completedAt: true,
  progressPercent: true,
  etaAt: true,
  errorCode: true,
} satisfies Prisma.ProcessingJobSelect

const finishedSelect = {
  task: true,
  status: true,
  startedAt: true,
  completedAt: true,
} satisfies Prisma.ProcessingJobSelect

type JobRow = Prisma.ProcessingJobGetPayload<{ select: typeof jobSelect }>
type FinishedRow = Prisma.ProcessingJobGetPayload<{ select: typeof finishedSelect }>

export type ProcessingJobView = {
  id: string
  task: string
  status: string
  workerId: string | null
  createdAt: string
  queuedAt: string | null
  processingFinishedAt: string | null
  startedAt: string | null
  completedAt: string | null
  progressPercent: number | null
  etaSeconds: number | null
  errorCode: string | null
}

export type ProcessingStatView = {
  task: string
  completed: number
  failed: number
  averageSeconds: number | null
}

export type ProcessingOverview = {
  tasks: string[]
  routing: ProcessingRoutingMap
  jobs: ProcessingJobView[]
  stats: ProcessingStatView[]
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null
  if (typeof value !== 'string') return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

function isoDate(value: unknown): string | null {
  return asDate(value)?.toISOString() ?? null
}

function remainingSeconds(value: unknown, now: number): number | null {
  const eta = asDate(value)
  if (eta === null) return null
  const remaining = eta.getTime() - now
  return remaining > 0 ? Math.ceil(remaining / MILLISECONDS_PER_SECOND) : null
}

export function publicProcessingJob(job: JobRow, now = Date.now()): ProcessingJobView {
  return {
    id: job.id,
    task: job.task,
    status: job.status,
    workerId: job.workerId ?? null,
    createdAt: isoDate(job.createdAt) ?? '',
    queuedAt: isoDate(job.queuedAt),
    processingFinishedAt: isoDate(job.processingFinishedAt),
    startedAt: isoDate(job.startedAt),
    completedAt: isoDate(job.completedAt),
    progressPercent: job.progressPercent ?? null,
    etaSeconds: remainingSeconds(job.etaAt, now),
    errorCode: job.errorCode ?? null,
  }
}

function durationMilliseconds(job: FinishedRow): number | null {
  const startedAt = asDate(job.startedAt)
  const completedAt = asDate(job.completedAt)
  if (startedAt === null || completedAt === null) return null
  const elapsed = completedAt.getTime() - startedAt.getTime()
  return elapsed >= 0 ? elapsed : null
}

type StatOptions = { finished: readonly FinishedRow[]; tasks: readonly string[] }

function taskStat({
  task,
  finished,
}: {
  task: string
  finished: readonly FinishedRow[]
}): ProcessingStatView {
  let completed = 0
  let failed = 0
  let totalDuration = 0
  let timedCompleted = 0
  for (const job of finished) {
    if (job.task !== task) continue
    if (job.status === FAILED_STATUS) {
      failed += 1
      continue
    }
    if (job.status !== COMPLETED_STATUS) continue
    completed += 1
    const duration = durationMilliseconds(job)
    if (duration === null) continue
    totalDuration += duration
    timedCompleted += 1
  }
  return {
    task,
    completed,
    failed,
    averageSeconds:
      timedCompleted > 0
        ? totalDuration / timedCompleted / MILLISECONDS_PER_SECOND
        : null,
  }
}

export function processingStats({ finished, tasks }: StatOptions): ProcessingStatView[] {
  return tasks.map((task) => taskStat({ task, finished }))
}

type OverviewOptions = { userId: string; tasks: readonly string[] }

export async function listProcessingOverview({
  userId,
  tasks,
}: OverviewOptions): Promise<ProcessingOverview> {
  const [policy, jobs, finished] = await Promise.all([
    prisma.workerPolicy.findUnique({
      where: { userId },
      select: { routing: true },
    }),
    prisma.processingJob.findMany({
      where: { userId },
      select: jobSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: JOB_LIMIT,
    }),
    prisma.processingJob.findMany({
      where: { userId, status: { in: [...FINISHED_STATUSES] } },
      select: finishedSelect,
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      take: STATS_LIMIT,
    }),
  ])
  const stored = parseStoredRoutingRecord(policy?.routing)
  const routing = resolveProcessingRouting({
    map: parseProcessingRoutingRecord({ record: stored, tasks }),
    tasks,
  })
  const now = Date.now()
  return {
    tasks: [...tasks],
    routing,
    jobs: jobs.map((job) => publicProcessingJob(job, now)),
    stats: processingStats({ finished, tasks }),
  }
}
