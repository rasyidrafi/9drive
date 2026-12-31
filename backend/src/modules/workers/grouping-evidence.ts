import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'

export const GROUPING_TASK = 'people.grouping' as const

export const DETACHED_GROUPING_EXECUTION_MODES = {
  'external-only': 'grouping-external-v2',
  specific: 'grouping-specific-v2',
} as const

export type GroupingRouteMode = keyof typeof DETACHED_GROUPING_EXECUTION_MODES
export type DetachedGroupingExecutionMode =
  (typeof DETACHED_GROUPING_EXECUTION_MODES)[GroupingRouteMode]

export const GROUPING_EVIDENCE_UNAVAILABLE_ERROR = 'GROUPING_EVIDENCE_UNAVAILABLE'

const DETACHED_EXECUTION_MODES: ReadonlySet<string> = new Set(
  Object.values(DETACHED_GROUPING_EXECUTION_MODES),
)
const ACTIVE_JOB_STATUSES = ['queued', 'leased'] as const
const DEFAULT_SWEEP_LIMIT = 100
const MAX_SWEEP_LIMIT = 1_000

export type GroupingEvidenceClient = Pick<
  Prisma.TransactionClient,
  'processingGroupingEvidence'
>

type DetachedGroupingJobOptions = {
  mode: GroupingRouteMode
  targetWorkerId: string | null
  params: Record<string, unknown>
  expiresAt: Date
}

type EvidenceQueryOptions = {
  db: GroupingEvidenceClient
  jobId: string
}

type EvidenceBatchDeleteOptions = {
  db: GroupingEvidenceClient
  jobIds: readonly string[]
}

type SweepOptions = {
  db?: GroupingEvidenceClient
  now?: Date
  limit?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function detachedGroupingExecutionMode(
  mode: GroupingRouteMode,
): DetachedGroupingExecutionMode {
  return mode === 'specific'
    ? DETACHED_GROUPING_EXECUTION_MODES.specific
    : DETACHED_GROUPING_EXECUTION_MODES['external-only']
}

export function isDetachedGroupingExecutionMode(
  value: string,
): value is DetachedGroupingExecutionMode {
  return DETACHED_EXECUTION_MODES.has(value)
}

export function isDetachedGroupingJob(job: {
  task: string
  executionMode: string
}): boolean {
  return job.task === GROUPING_TASK && isDetachedGroupingExecutionMode(job.executionMode)
}

export function parseDetachedGroupingParams(
  value: unknown,
): Record<string, unknown> | null {
  if (!isRecord(value) || !Object.hasOwn(value, 'request')) return null
  return value
}

export function detachedGroupingJobData({
  mode,
  targetWorkerId,
  params,
  expiresAt,
}: DetachedGroupingJobOptions) {
  if (!isRecord(params) || !Object.hasOwn(params, 'request')) {
    throw new Error('Invalid grouping evidence.')
  }
  if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) {
    throw new Error('Invalid grouping evidence expiry.')
  }
  assertDetachedGroupingTarget({ mode, targetWorkerId })
  return {
    executionMode: detachedGroupingExecutionMode(mode),
    targetWorkerId,
    params: {},
    groupingEvidence: {
      create: {
        params: params as Prisma.InputJsonValue,
        expiresAt,
      },
    },
  }
}

function assertDetachedGroupingTarget({
  mode,
  targetWorkerId,
}: Pick<DetachedGroupingJobOptions, 'mode' | 'targetWorkerId'>): void {
  if (mode === 'specific') {
    if (typeof targetWorkerId !== 'string' || targetWorkerId === '') {
      throw new Error('Invalid grouping target worker.')
    }
    return
  }
  if (targetWorkerId !== null) {
    throw new Error('Invalid grouping target worker.')
  }
}

export async function readDetachedGroupingParams({
  db,
  jobId,
}: EvidenceQueryOptions): Promise<Record<string, unknown> | null> {
  const evidence = await db.processingGroupingEvidence.findUnique({
    where: { jobId },
    select: { params: true },
  })
  return parseDetachedGroupingParams(evidence?.params)
}

export async function deleteDetachedGroupingEvidence({
  db,
  jobId,
}: EvidenceQueryOptions): Promise<number> {
  const result = await db.processingGroupingEvidence.deleteMany({
    where: { jobId },
  })
  return result.count
}

export async function deleteDetachedGroupingEvidenceForJobs({
  db,
  jobIds,
}: EvidenceBatchDeleteOptions): Promise<number> {
  const ids = [...new Set(jobIds)]
  if (ids.length === 0) return 0
  const result = await db.processingGroupingEvidence.deleteMany({
    where: { jobId: { in: ids } },
  })
  return result.count
}

function expiredEvidenceWhere(now: Date): Prisma.ProcessingGroupingEvidenceWhereInput {
  return {
    expiresAt: { lte: now },
    job: {
      is: {
        OR: [
          { expiresAt: { lte: now } },
          { status: { notIn: [...ACTIVE_JOB_STATUSES] } },
        ],
      },
    },
  }
}

export async function sweepExpiredGroupingEvidence({
  db = prisma,
  now = new Date(),
  limit = DEFAULT_SWEEP_LIMIT,
}: SweepOptions = {}): Promise<number> {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('Invalid grouping evidence sweep time.')
  }
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('Invalid grouping evidence sweep limit.')
  }
  const take = Math.min(MAX_SWEEP_LIMIT, limit)
  const where = expiredEvidenceWhere(now)
  const expired = await db.processingGroupingEvidence.findMany({
    where,
    select: { jobId: true },
    orderBy: { expiresAt: 'asc' },
    take,
  })
  if (expired.length === 0) return 0
  const result = await db.processingGroupingEvidence.deleteMany({
    where: {
      jobId: { in: expired.map(row => row.jobId) },
      ...where,
    },
  })
  return result.count
}
