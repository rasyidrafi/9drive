import { readPlan } from './worker-plan.js'
import type { CompressionProfile } from './profiles.js'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { compressionTasks } from './policy.js'
import { activeStage } from './stage-progress.js'
import { currentProgress } from '../workers/progress.js'
import { parseRouting, externalMayClaim, resolveRouting } from './routing.js'

const PAGE_SIZE = 50
// WHY: Numbered pages use the shared frontend pager size; cursor pages keep PAGE_SIZE.
const NUMBERED_PAGE_SIZE = 40
const NO_SAVINGS_BYTES = 0n
// WHY: Cursor v2 keys on updatedAt so recently changed jobs sort first; v1 cursors are rejected and clients refetch.
const CURSOR_VERSION = 2
const CURSOR_KEYS = { version: 'v', updatedAt: 'u', id: 'i' } as const

const jobSelect = {
  id: true,
  fileId: true,
  task: true,
  status: true,
  mode: true,
  mimeType: true,
  outputMime: true,
  originalBytes: true,
  outputBytes: true,
  partialFrames: true,
  expiresAt: true,
  errorCode: true,
  createdAt: true,
  updatedAt: true,
  queuedAt: true,
  startedAt: true,
  processingFinishedAt: true,
  completedAt: true,
  progressPercent: true,
  etaAt: true,
  leaseExpiresAt: true,
  leaseHash: true,
  file: { select: { name: true } },
} satisfies Prisma.CompressionJobSelect

type JobRow = Prisma.CompressionJobGetPayload<{ select: typeof jobSelect }>
type JobCursor = Pick<JobRow, 'updatedAt' | 'id'>
type Policy = { workerPlan?: string | null; automatic: boolean; imageMiB: number; videoMiB: number; mode: string }
type ListQuery = { cursor?: string; page?: number; status?: string; task?: string }
export type WorkerView = {
  profiles?: CompressionProfile[]
  id: string
  name: string
  tasks: string[]
  online: boolean
  paused: boolean
}

export function publicPolicy(row: Policy | null) {
  if (!row) return { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review' }
  return {
    ...(row.workerPlan != null ? { preferences: readPlan(row.workerPlan).preferences } : {}),
    ...(row.mode === 'replace' ? { replaceConfirmationRequired: true } : {}),
    automatic: row.mode === 'replace' ? false : row.automatic,
    imageMiB: row.imageMiB,
    videoMiB: row.videoMiB,
    mode: row.mode === 'replace-v2' ? 'replace' : 'review',
  }
}

function jobTiming(job: JobRow) {
  return {
    queuedAt: job.queuedAt.toISOString(),
    startedAt: job.startedAt?.toISOString() ?? null,
    processingFinishedAt: job.processingFinishedAt?.toISOString() ?? null,
    completedAt: job.completedAt?.toISOString() ?? null,
    ...currentProgress(job),
    ...activeStage(job),
  }
}

// WHY: Automatic publication uses the same durable staging state but requires no review action.
const automaticRetry = { mode: 'replace-v2', OR: [{ errorCode: null }, { errorCode: 'PUBLICATION_BLOCKED' }] }
const publishing = { status: 'review', ...automaticRetry }
const needsReview = { status: 'review', NOT: automaticRetry }

function publicStatus(job: JobRow, available: Set<string>) {
  if (job.status === 'review' && job.mode === 'replace-v2' && (job.errorCode === null || job.errorCode === 'PUBLICATION_BLOCKED')) return 'validating'
  return job.status === 'queued' && !available.has(job.task) ? 'waiting' : job.status
}

function publicJob(job: JobRow, available: Set<string>) {
  return {
    id: job.id,
    fileId: job.fileId,
    name: job.file.name,
    task: job.task,
    // WHY: Waiting is projected from worker availability, not persisted as a job transition.
    status: publicStatus(job, available),
    partialFrames: job.partialFrames,
    retainedCopy: job.status === 'completed' && job.mode === 'derivative',
    mimeType: job.mimeType,
    outputMime: job.outputMime ?? null,
    originalBytes: String(job.originalBytes),
    outputBytes: job.outputBytes == null ? null : String(job.outputBytes),
    expiresAt: job.expiresAt ? job.expiresAt.toISOString() : null,
    errorCode: job.errorCode ?? null,
    createdAt: job.createdAt.toISOString(),
    ...jobTiming(job),
  }
}

function encodeCursor(row: JobCursor): string {
  return Buffer.from(
    JSON.stringify({
      [CURSOR_KEYS.version]: CURSOR_VERSION,
      [CURSOR_KEYS.updatedAt]: row.updatedAt.toISOString(),
      [CURSOR_KEYS.id]: row.id,
    }),
    'utf8',
  ).toString('base64url')
}

function decodeCursor(cursor: string): JobCursor {
  try {
    const payload: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (typeof payload !== 'object' || payload === null) throw new Error('bad cursor')
    const {
      [CURSOR_KEYS.version]: version,
      [CURSOR_KEYS.updatedAt]: timestamp,
      [CURSOR_KEYS.id]: id,
    } = payload as Record<string, unknown>
    if (
      version !== CURSOR_VERSION ||
      typeof timestamp !== 'string' ||
      typeof id !== 'string' ||
      !id
    )
      throw new Error('bad cursor')
    const updatedAt = new Date(timestamp)
    if (!Number.isFinite(updatedAt.getTime())) throw new Error('bad cursor')
    return { updatedAt, id }
  } catch {
    throw new HttpError(HTTP.BAD_REQUEST, 'INVALID_CURSOR', 'Invalid cursor.')
  }
}

function cursorFilter(value: string | undefined): Prisma.CompressionJobWhereInput {
  if (value === undefined || value === '') return {}
  const { updatedAt, id } = decodeCursor(value)
  return { OR: [{ updatedAt: { lt: updatedAt } }, { updatedAt, id: { lt: id } }] }
}

function statusFilter(
  status: string | undefined,
  available: Set<string>,
): Prisma.CompressionJobWhereInput {
  if (status === 'review') return needsReview
  if (status === 'validating') return { AND: [{ OR: [{ status }, publishing] }] }
  if (status === 'waiting' || status === 'queued') {
    return {
      status: 'queued',
      task: {
        in: compressionTasks.filter((task) => available.has(task) === (status === 'queued')),
      },
    }
  }
  return status === undefined || status === '' ? {} : { status }
}

function readList({ userId, where, skip, take }: {
  userId: string
  where: Prisma.CompressionJobWhereInput
  skip?: number
  take?: number
}) {
  const completed = { userId, status: 'completed', mode: { not: 'derivative' }, outputBytes: { not: null }, file: { userId } }
  return Promise.all([
    prisma.compressionJob.findMany({
      where,
      select: jobSelect,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip,
      take: take ?? PAGE_SIZE + 1,
    }),
    prisma.compressionJob.groupBy({
      by: ['task'],
      where: completed,
      _sum: { originalBytes: true, outputBytes: true },
    }),
    prisma.compressionJob.count({ where: { userId, file: { userId }, ...needsReview } }),
  ])
}

function savedBytes(groups: { _sum: { originalBytes: bigint | null; outputBytes: bigint | null } }[]) {
  const difference = groups.reduce((total, { _sum }) =>
    total + (_sum.originalBytes ?? NO_SAVINGS_BYTES) - (_sum.outputBytes ?? NO_SAVINGS_BYTES), NO_SAVINGS_BYTES)
  return (difference > NO_SAVINGS_BYTES ? difference : NO_SAVINGS_BYTES).toString()
}

export async function listCompression({
  userId,
  query,
  workers,
}: {
  userId: string
  query: ListQuery
  workers: WorkerView[]
}) {
  const pagination = cursorFilter(query.cursor)
  const policyRow = await prisma.compressionPolicy.findUnique({ where: { userId } })
  const routing = resolveRouting(parseRouting(policyRow?.routing))
  const available = new Set<string>(Object.entries(routing).filter(([task, rule]) => workers.some(worker =>
    worker.online && !worker.paused && worker.tasks.includes(task) &&
    externalMayClaim(rule, worker.id),
  )).map(([task]) => task))
  const where = {
    userId,
    file: { userId },
    ...statusFilter(query.status, available),
    ...(query.task === undefined || query.task === '' ? {} : { task: query.task }),
    ...pagination,
  }
  const overview = {
    policy: publicPolicy(policyRow),
    workers: workers.map((worker) => ({
      id: worker.id,
      name: worker.name,
      ...(worker.profiles ? { profiles: worker.profiles } : {}),
      tasks: [...worker.tasks],
      online: Boolean(worker.online),
      paused: Boolean(worker.paused),
    })),
  }
  if (query.page !== undefined) {
    const total = await prisma.compressionJob.count({ where })
    const page = Math.min(query.page, Math.max(1, Math.ceil(total / NUMBERED_PAGE_SIZE)))
    const [rows, savings, reviewCount] = await readList({
      userId,
      where,
      skip: (page - 1) * NUMBERED_PAGE_SIZE,
      take: NUMBERED_PAGE_SIZE,
    })
    return {
      ...overview,
      jobs: rows.map((row) => publicJob(row, available)),
      nextCursor: null,
      total,
      page,
      savedBytes: savedBytes(savings),
      savedImageBytes: savedBytes(savings.filter(group => group.task === 'image.compress')),
      savedVideoBytes: savedBytes(savings.filter(group => group.task === 'video.compress')),
      reviewCount,
    }
  }
  const [rows, savings, reviewCount] = await readList({ userId, where })
  const cursorPage = rows.slice(0, PAGE_SIZE)
  const last = cursorPage.at(-1)
  return {
    ...overview,
    jobs: cursorPage.map((row) => publicJob(row, available)),
    nextCursor: rows.length > PAGE_SIZE && last ? encodeCursor(last) : null,
    savedBytes: savedBytes(savings),
    savedImageBytes: savedBytes(savings.filter(group => group.task === 'image.compress')),
    savedVideoBytes: savedBytes(savings.filter(group => group.task === 'video.compress')),
    reviewCount,
  }
}
