import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { notifyQueue } from './queue.js'
import { grantsSchema, permits, tasks, type Grant } from './tasks.js'
import { issueToken, tokenHash } from './worker-auth.js'

const MAX_ATTEMPTS = 3
const BACKFILL_SIZE = 100
const ENROLLMENT_MS = 15 * 60_000

const workerSelect = {
  id: true, name: true, status: true, grants: true,
  lastSeenAt: true, createdAt: true, maxConcurrency: true, enrollmentExpiresAt: true,
} satisfies Prisma.AiWorkerSelect

const jobSelect = {
  id: true, fileId: true, status: true, attempt: true, modelId: true, modelRevision: true,
  errorCode: true, updatedAt: true, task: true,
} satisfies Prisma.AiJobSelect

const clearedLease = { workerId: null, leaseHash: null, leaseExpiresAt: null }

type WorkerStatus = 'active' | 'paused' | 'revoked'

function publicWorker(worker: Prisma.AiWorkerGetPayload<{ select: typeof workerSelect }>) {
  return { ...worker, grants: grantsSchema.parse(worker.grants) }
}

// Never load OCR, biometric data or vectors into an admin response query.
// Retrieve only classification outputs in one bounded lookup per snapshot.
async function publicJobs(tx: Prisma.TransactionClient, userId: string,
  jobs: Prisma.AiJobGetPayload<{ select: typeof jobSelect }>[]) {
  const ids = jobs.filter(job => job.task === 'image.classification' && job.status === 'completed').map(job => job.id)
  const labels = ids.length ? await tx.aiJob.findMany({
    where: { userId, file: { userId }, id: { in: ids }, task: 'image.classification', status: 'completed' },
    select: { id: true, result: true },
  }) : []
  const results = new Map(labels.map(job => [job.id, job.result]))
  return jobs.map(job => ({ ...job, result: results.get(job.id) ?? null }))
}

function workerNotFound() {
  return new HttpError(404, 'AI_WORKER_NOT_FOUND', 'Worker not found.')
}

function jobNotFound() {
  return new HttpError(404, 'AI_JOB_NOT_FOUND', 'Job not found.')
}

function wakeQueue(queued: number) {
  // The database has committed; a wakeup is only an optimization.
  if (queued > 0) void notifyQueue().catch(() => {})
}

async function writeTransaction<T>(write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await prisma.$transaction(write, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
    } catch (error) {
      // Locking queries can surface a MySQL deadlock either as P2034 or as a raw-query error.
      if (i >= 2 || !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        !(error.code === 'P2034' || (error.code === 'P2010' && error.meta?.code === '1213'))) throw error
    }
  }
}

async function ownedWorker(db: Prisma.TransactionClient, userId: string, id: string) {
  const worker = await db.aiWorker.findFirst({ where: { id, userId }, select: workerSelect })
  if (!worker) throw workerNotFound()
  return worker
}

async function lockWorker(tx: Prisma.TransactionClient, userId: string, id: string) {
  // Same row lock as claim/worker mutations. Once a pause or revoke commits, no old
  // session or lease can survive it, even if a worker call was already in flight.
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM ai_workers WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
  `
  if (rows.length === 0) throw workerNotFound()
  return ownedWorker(tx, userId, rows[0].id)
}

export async function listWorkers(userId: string) {
  const rows = await prisma.aiWorker.findMany({ where: { userId }, select: workerSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
  return rows.map(publicWorker)
}

export async function createWorker(userId: string, input: { name: string; maxConcurrency: number; grants: Grant[] }) {
  const enrollmentToken = issueToken()
  const worker = await prisma.aiWorker.create({
    data: {
      ...input, userId, status: 'pending', enrollmentHash: tokenHash(enrollmentToken),
      enrollmentExpiresAt: new Date(Date.now() + ENROLLMENT_MS),
    },
    select: workerSelect,
  })
  return { worker: publicWorker(worker), enrollmentToken }
}

export async function setWorkerStatus(userId: string, id: string, status: WorkerStatus) {
  const { worker, released } = await writeTransaction(async (tx) => {
    const before = await lockWorker(tx, userId, id)
    if (before.status === status) return { worker: before, released: 0 }
    if (before.status === 'revoked' || (before.status === 'pending' && status !== 'revoked')) {
      throw new HttpError(409, 'AI_WORKER_STATUS_CONFLICT', 'Worker cannot change to that status.')
    }

    const worker = await tx.aiWorker.update({
      where: { id: before.id, userId },
      data: {
        status,
        ...(status !== 'active' ? { sessionHash: null, sessionExpiresAt: null } : {}),
        ...(status === 'revoked' ? { credentialHash: null, enrollmentHash: null, enrollmentExpiresAt: null } : {}),
      },
      select: workerSelect,
    })
    if (status === 'active') return { worker, released: 0 }

    const leased = { userId, workerId: worker.id, status: 'leased' }
    const { count: released } = await tx.aiJob.updateMany({
      where: { ...leased, attempt: { lt: MAX_ATTEMPTS } },
      data: { ...clearedLease, status: 'queued', availableAt: new Date(), errorCode: null },
    })
    await tx.aiJob.updateMany({
      where: { ...leased, attempt: { gte: MAX_ATTEMPTS } },
      data: { ...clearedLease, status: 'failed', errorCode: status === 'paused' ? 'WORKER_PAUSED' : 'WORKER_REVOKED' },
    })
    return { worker, released }
  })
  wakeQueue(released)
  return publicWorker(worker)
}

// Hold a shared lock on eligible file rows through each write, so a concurrent
// delete/metadata change cannot slip between the eligibility check and enqueue.
function lockImageFiles(tx: Prisma.TransactionClient, userId: string, filter: Prisma.Sql, limit: number) {
  return tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM files
    WHERE user_id = ${userId} AND status = 'active' AND mime_type LIKE 'image/%' ${filter}
    ORDER BY id ASC LIMIT ${limit} FOR SHARE
  `)
}

async function enqueueWithWorker(
  userId: string,
  workerId: string,
  grant: Grant,
  selectFiles: (tx: Prisma.TransactionClient) => Promise<Array<{ id: string }>>,
  batchSize: number,
) {
  const result = await writeTransaction(async (tx) => {
    const worker = await lockWorker(tx, userId, workerId)
    if (worker.status === 'revoked') throw new HttpError(409, 'AI_WORKER_REVOKED', 'Worker has been revoked.')
    if (!permits(worker, grant)) throw new HttpError(400, 'AI_GRANT_NOT_ALLOWED', 'Worker is not approved for this task and model.')
    const rows = await selectFiles(tx)
    const files = rows.slice(0, batchSize)
    const { count: queued } = files.length ? await tx.aiJob.createMany({
      data: files.map(({ id: fileId }) => ({ userId, fileId, ...grant })),
      skipDuplicates: true,
    }) : { count: 0 }
    return { queued, nextCursor: rows.length > batchSize ? files[files.length - 1].id : null }
  })
  wakeQueue(result.queued)
  return result
}

export async function enqueueJobs(userId: string, workerId: string, fileIds: string[], grant: Grant) {
  const { queued } = await enqueueWithWorker(userId, workerId, grant,
    (tx) => lockImageFiles(tx, userId, Prisma.sql`AND id IN (${Prisma.join([...new Set(fileIds)])})`, fileIds.length),
    fileIds.length,
  )
  return { queued }
}

export function backfillJobs(userId: string, workerId: string, grant: Grant, cursor?: string) {
  return enqueueWithWorker(userId, workerId, grant,
    (tx) => lockImageFiles(tx, userId, cursor === undefined ? Prisma.empty : Prisma.sql`AND id > ${cursor}`, BACKFILL_SIZE + 1),
    BACKFILL_SIZE,
  )
}

function ownedJobs(userId: string) {
  return { userId, task: { in: tasks }, file: { userId } } satisfies Prisma.AiJobWhereInput
}

export function listJobs(userId: string, workerId?: string) {
  return prisma.$transaction(async (tx) => {
    const where: Prisma.AiJobWhereInput = ownedJobs(userId)
    if (workerId !== undefined) {
      const worker = await ownedWorker(tx, userId, workerId)
      // The profile columns and deduplication key use a case-sensitive collation.
      where.OR = grantsSchema.parse(worker.grants)
    }
    const counts = { queued: 0, leased: 0, completed: 0, failed: 0 }
    const byStatus = await tx.aiJob.groupBy({ by: ['status'], where, _count: { _all: true } })
    for (const { status, _count } of byStatus) {
      if (status === 'queued' || status === 'leased' || status === 'completed' || status === 'failed') counts[status] = _count._all
    }
    const jobs = await tx.aiJob.findMany({ where, select: jobSelect, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: 50 })
    return { counts, jobs: await publicJobs(tx, userId, jobs) }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export async function getJob(userId: string, id: string) {
  return prisma.$transaction(async (tx) => {
    const job = await tx.aiJob.findFirst({ where: { ...ownedJobs(userId), id }, select: jobSelect })
    if (!job) throw jobNotFound()
    const [visible] = await publicJobs(tx, userId, [job])
    return visible
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export async function retryJob(userId: string, id: string, faceConsent = false) {
  const where = { ...ownedJobs(userId), id }
  const conflict = () => new HttpError(409, 'AI_JOB_NOT_FAILED', 'Only failed jobs can be retried.')
  await writeTransaction(async (tx) => {
    const job = await tx.aiJob.findFirst({ where, select: { fileId: true, status: true, task: true } })
    if (!job) throw jobNotFound()
    if (job.task === 'face.analysis' && !faceConsent) throw new HttpError(400, 'AI_FACE_CONSENT_REQUIRED', 'Confirm face analysis.')
    if (job.status !== 'failed') throw conflict()
    const files = await lockImageFiles(tx, userId, Prisma.sql`AND id = ${job.fileId}`, 1)
    if (files.length === 0) throw jobNotFound()

    const { count } = await tx.aiJob.updateMany({
      where: { ...where, status: 'failed' },
      data: {
        ...clearedLease, status: 'queued', attempt: 0, availableAt: new Date(),
        errorCode: null, completedAt: null, result: Prisma.DbNull,
      },
    })
    if (count !== 1) throw conflict()
  })
  wakeQueue(1)
  return { queued: 1 }
}
