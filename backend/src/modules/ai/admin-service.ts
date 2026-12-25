import { workerTransaction, online } from '../workers/runtime.js'
import { mediaGrants } from '../media/types.js'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { notifyQueue } from './queue.js'
import { enrollmentGrantsSchema } from './enrollment.js'
import { isModelAgnostic, matchesGrant, queueProfile, resultSchema, tasks, type Grant, type modelAgnosticTasks } from './tasks.js'
import { loadCurrentTaxonomy } from './taxonomy/repository.js'
import { issueToken, tokenHash } from './worker-auth.js'
import { activeCompressionStatuses, compressionDelay, delayAi, delayAiForFiles, type CompressionDelay } from './compression.js'
import { mediaSourceSelect } from '../media/version.js'

const MAX_ATTEMPTS = 3
const BACKFILL_SIZE = 100
const ENROLLMENT_MS = 15 * 60_000

const workerSelect = {
  id: true, name: true, status: true, grants: true, compressionGrants: true, managedKey: true,
  lastSeenAt: true, createdAt: true, maxConcurrency: true, enrollmentExpiresAt: true,
} satisfies Prisma.RegisteredWorkerSelect

const jobSelect = {
  id: true, fileId: true, status: true, attempt: true, modelId: true, modelRevision: true,
  executionModelId: true, executionModelRevision: true, taxonomyVersion: true,
  errorCode: true, updatedAt: true, createdAt: true, compressionDeadline: true, task: true,
} satisfies Prisma.AiJobSelect

const clearedLease = { workerId: null, leaseHash: null, leaseExpiresAt: null }
const clearedResult = { ...clearedLease, errorCode: null, completedAt: null, result: Prisma.DbNull }
const manualJob = { automatic: false, automaticRevoked: false }
const terminalStatuses = ['completed', 'failed', 'cancelled', 'deleted']
const newestJobFirst = [{ updatedAt: 'desc' }, { id: 'desc' }] satisfies Prisma.AiJobOrderByWithRelationInput[]

type WorkerStatus = 'active' | 'paused' | 'revoked'

type JobRow = Prisma.AiJobGetPayload<{ select: typeof jobSelect }>

function publicWorker(worker: Prisma.RegisteredWorkerGetPayload<{ select: typeof workerSelect }>) {
  const { managedKey: _managed, compressionGrants: _compression, ...rest } = worker
  return { ...rest, online: online(worker, 120_000), grants: enrollmentGrantsSchema.parse(worker.grants) }
}

function publicJob(job: JobRow, delay: CompressionDelay | null = null) {
  const { executionModelId, executionModelRevision, createdAt: _createdAt, compressionDeadline: _deadline, ...fields } = job
  const rest = { ...fields, delay }
  if (job.status === 'queued') return isModelAgnostic(job.task) ? { ...rest, modelId: '', modelRevision: '' } : rest
  return executionModelId && executionModelRevision ? { ...rest, modelId: executionModelId, modelRevision: executionModelRevision } : rest
}

async function jobDelays(tx: Prisma.TransactionClient, userId: string, jobs: JobRow[]) {
  const queued = jobs.filter(job => job.status === 'queued')
  const result = new Map<string, CompressionDelay>()
  if (!queued.length) return result
  const compressions = await tx.compressionJob.findMany({ where: { userId,
    fileId: { in: [...new Set(queued.map(job => job.fileId))] }, status: { in: [...activeCompressionStatuses] } },
    select: { fileId: true, userId: true, sourceVersion: true, status: true, createdAt: true } })
  if (!compressions.length) return result
  const files = await tx.file.findMany({ where: { userId, id: { in: [...new Set(compressions.map(row => row.fileId))] } },
    select: mediaSourceSelect })
  const byId = new Map(files.map(file => [file.id, file]))
  const [{ ts }] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  for (const job of queued) {
    const file = byId.get(job.fileId)
    const delay = file && compressionDelay(file, compressions, job, ts)
    if (delay) result.set(job.id, delay)
  }
  return result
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
  const delays = await jobDelays(tx, userId, jobs)
  return jobs.map(job => ({ ...publicJob(job, delays.get(job.id) ?? null), result: results.get(job.id) ?? null }))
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


async function ownedWorker(db: Prisma.TransactionClient, userId: string, id: string) {
  const worker = await db.registeredWorker.findFirst({ where: { id, userId, compressionGrants: { equals: Prisma.DbNull } }, select: workerSelect })
  if (!worker || worker.compressionGrants != null || mediaGrants(worker.grants).length) throw workerNotFound()
  return worker
}

async function lockWorker(tx: Prisma.TransactionClient, userId: string, id: string) {
  // Same row lock as claim/worker mutations. Once a pause or revoke commits, no old
  // session or lease can survive it, even if a worker call was already in flight.
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM workers WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
  `
  if (rows.length === 0) throw workerNotFound()
  return ownedWorker(tx, userId, rows[0].id)
}

export async function listWorkers(userId: string, externalOnly = false) {
  const rows = await prisma.registeredWorker.findMany({ where: { userId, compressionGrants: { equals: Prisma.DbNull }, ...(externalOnly ? { managedKey: null } : {}) }, select: workerSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
  return rows.filter(row => row.compressionGrants == null && !mediaGrants(row.grants).length).map(publicWorker)
}

export async function createWorker(userId: string, input: { name: string; maxConcurrency: number; grants: Grant[] }) {
  const enrollmentToken = issueToken()
  const worker = await prisma.registeredWorker.create({
    data: {
      ...input, userId, status: 'pending', enrollmentHash: tokenHash(enrollmentToken),
      enrollmentExpiresAt: new Date(Date.now() + ENROLLMENT_MS),
    },
    select: workerSelect,
  })
  return { worker: publicWorker(worker), enrollmentToken }
}

export async function setWorkerStatus(userId: string, id: string, status: WorkerStatus, managed = false) {
  const { worker, released } = await workerTransaction(async (tx) => {
    const before = await lockWorker(tx, userId, id)
    if (Boolean(before.managedKey) !== managed || before.managedKey === 'cloud') throw workerNotFound()
    if (before.status === status) return { worker: before, released: 0 }
    if (before.status === 'revoked' || (before.status === 'pending' && status !== 'revoked')) {
      throw new HttpError(409, 'AI_WORKER_STATUS_CONFLICT', 'Worker cannot change to that status.')
    }

    const worker = await tx.registeredWorker.update({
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
    const retryableLease = { ...leased, automaticRevoked: false }
    const { count: released } = await tx.aiJob.updateMany({
      where: { ...retryableLease, attempt: { lt: MAX_ATTEMPTS } },
      data: { ...clearedLease, status: 'queued', availableAt: new Date(), errorCode: null },
    })
    await tx.aiJob.updateMany({
      where: { ...retryableLease, attempt: { gte: MAX_ATTEMPTS } },
      data: { ...clearedLease, status: 'failed', errorCode: status === 'paused' ? 'WORKER_PAUSED' : 'WORKER_REVOKED' },
    })
    await tx.aiJob.updateMany({
      where: { ...leased, automaticRevoked: true },
      data: { ...clearedResult, status: 'cancelled' },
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

type EnqueueTarget =
  | { workerId: string; grant: Grant }
  | { grant: { task: typeof modelAgnosticTasks[number] } }

async function enqueue(
  userId: string,
  target: EnqueueTarget,
  selectFiles: (tx: Prisma.TransactionClient) => Promise<Array<{ id: string }>>,
  batchSize: number,
) {
  const profile = 'workerId' in target ? queueProfile(target.grant) : { task: target.grant.task, modelId: '', modelRevision: '' }
  // Pin the taxonomy version at creation; claim never re-pins (see job-service).
  const taxonomyVersion = (await loadCurrentTaxonomy()).version
  const result = await workerTransaction(async (tx) => {
    if ('workerId' in target) {
      const worker = await lockWorker(tx, userId, target.workerId)
      if (worker.status === 'revoked') throw new HttpError(409, 'AI_WORKER_REVOKED', 'Worker has been revoked.')
      if (!enrollmentGrantsSchema.parse(worker.grants).some(grant => matchesGrant(grant, target.grant)))
        throw new HttpError(400, 'AI_GRANT_NOT_ALLOWED', 'Worker is not approved for this task and model.')
    }
    const rows = await selectFiles(tx)
    const files = rows.slice(0, batchSize)
    const { count: queued } = files.length ? await tx.aiJob.createMany({
      data: files.map(({ id: fileId }) => ({ userId, fileId, ...profile, taxonomyVersion })),
      skipDuplicates: true,
    }) : { count: 0 }
    if (files.length) await tx.aiJob.updateMany({
      where: {
        userId, fileId: { in: files.map(file => file.id) }, ...profile, status: 'queued',
        OR: [{ automatic: true }, { automaticRevoked: true }],
      },
      data: manualJob,
    })
    await delayAiForFiles(tx, userId, files.map(file => file.id))
    return { queued, nextCursor: rows.length > batchSize ? files[files.length - 1].id : null }
  })
  wakeQueue(result.queued)
  return result
}

export async function enqueueJobs(userId: string, target: EnqueueTarget, fileIds: string[]) {
  const { queued } = await enqueue(userId, target,
    (tx) => lockImageFiles(tx, userId, Prisma.sql`AND id IN (${Prisma.join([...new Set(fileIds)])})`, fileIds.length),
    fileIds.length,
  )
  return { queued }
}

export function backfillJobs(userId: string, target: EnqueueTarget, cursor?: string) {
  return enqueue(userId, target,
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
      where.OR = enrollmentGrantsSchema.parse(worker.grants).map(grant =>
        isModelAgnostic(grant.task) ? { task: grant.task } : grant)
    }
    const counts = { queued: 0, leased: 0, completed: 0, failed: 0, cancelled: 0, deleted: 0 }
    const byStatus = await tx.aiJob.groupBy({ by: ['status'], where, _count: { _all: true } })
    for (const { status, _count } of byStatus) {
      if (Object.hasOwn(counts, status)) counts[status as keyof typeof counts] = _count._all
    }
    const jobs = await tx.aiJob.findMany({ where, select: jobSelect, orderBy: newestJobFirst, take: 50 })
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

// Never serialize raw model output: allowlist display fields, especially for biometric data.
function displayResult(task: string, value: unknown) {
  const parsed = resultSchema.safeParse(value)
  if (!parsed.success || parsed.data.task !== task) return null
  const result = JSON.parse(parsed.data.json)
  switch (task) {
    case 'image.classification': return { labels: result.labels }
    case 'image.caption': return { caption: result.caption }
    case 'image.ocr': return { text: result.text, lines: result.lines }
    case 'image.object_detection': return { objects: result.objects }
    case 'image.embedding': return { dimensions: result.vector.length }
    case 'face.analysis': return {
      faceCount: result.faces.length,
      faces: result.faces.map(({ box, score }: { box: number[]; score: number }) => ({ box, score })),
    }
    default: return null
  }
}

export function listFileTasks(userId: string, fileId: string, includeResults = false) {
  return prisma.$transaction(async (tx) => {
    const file = await tx.file.findFirst({
      where: { id: fileId, userId, status: 'active', mimeType: { startsWith: 'image/' } }, select: { id: true },
    })
    if (!file) throw new HttpError(404, 'FILE_NOT_FOUND', 'Image not found.')

    // Keep the status endpoint metadata-only. Only the dedicated results view reads output.
    const rows = await tx.aiJob.findMany({
      where: { ...ownedJobs(userId), fileId: file.id }, select: jobSelect, orderBy: newestJobFirst,
    })
    const results = includeResults ? await tx.aiJob.findMany({
      where: { ...ownedJobs(userId), fileId: file.id, status: 'completed' },
      select: { id: true, task: true, result: true },
    }) : []
    const delays = await jobDelays(tx, userId, rows)
    const outputs = new Map(results.map(row => [row.id, displayResult(row.task, row.result)]))
    return { tasks: tasks.map(task => {
      const jobs = rows.filter(job => job.task === task).map(job => includeResults
        ? { ...publicJob(job, delays.get(job.id) ?? null), output: outputs.get(job.id) ?? null } : publicJob(job, delays.get(job.id) ?? null))
      return { task, status: jobs[0]?.status ?? 'not_started', jobs }
    }) }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

async function queueAgain(userId: string, id: string, faceConsent: boolean, reprocess: boolean) {
  const where = { ...ownedJobs(userId), id }
  const conflict = () => reprocess
    ? new HttpError(409, 'AI_JOB_NOT_TERMINAL', 'Only terminal jobs can be reprocessed.')
    : new HttpError(409, 'AI_JOB_NOT_FAILED', 'Only failed jobs can be retried.')
  await workerTransaction(async (tx) => {
    const job = await tx.aiJob.findFirst({ where, select: { fileId: true, status: true, task: true, updatedAt: true } })
    if (!job) throw jobNotFound()
    if (job.task === 'face.analysis' && !faceConsent) throw new HttpError(400, 'AI_FACE_CONSENT_REQUIRED', 'Confirm face analysis.')
    if (reprocess ? !terminalStatuses.includes(job.status) : job.status !== 'failed') throw conflict()
    const files = await lockImageFiles(tx, userId, Prisma.sql`AND id = ${job.fileId}`, 1)
    if (files.length === 0) throw jobNotFound()

    const { count } = await tx.aiJob.updateMany({
      where: { ...where, status: job.status, updatedAt: job.updatedAt },
      data: { ...clearedResult, executionModelId: null, executionModelRevision: null, ...manualJob, status: 'queued', attempt: 0, availableAt: new Date() },
    })
    if (count !== 1) throw conflict()
    await delayAi(tx, userId, job.fileId)
  })
  wakeQueue(1)
  return { queued: 1 }
}

export function retryJob(userId: string, id: string, faceConsent = false) {
  return queueAgain(userId, id, faceConsent, false)
}

export function reprocessJob(userId: string, id: string, faceConsent = false) {
  return queueAgain(userId, id, faceConsent, true)
}

async function tombstoneJob(userId: string, id: string, status: 'cancelled' | 'deleted') {
  const where = { ...ownedJobs(userId), id }
  const expected = status === 'cancelled' ? 'queued' : 'completed'
  const conflict = () => status === 'cancelled'
    ? new HttpError(409, 'AI_JOB_NOT_QUEUED', 'Only queued jobs can be cancelled.')
    : new HttpError(409, 'AI_JOB_NOT_COMPLETED', 'Only completed job results can be deleted.')
  await workerTransaction(async (tx) => {
    const job = await tx.aiJob.findFirst({ where, select: { status: true, updatedAt: true } })
    if (!job) throw jobNotFound()
    if (job.status !== expected) throw conflict()

    // Keep the unique file/task/model/revision row so scheduling cannot recreate it.
    const { count } = await tx.aiJob.updateMany({
      where: { ...where, status: expected, updatedAt: job.updatedAt },
      data: { ...clearedResult, status },
    })
    if (count !== 1) throw conflict()
  })
  return { status }
}

export function cancelJob(userId: string, id: string) {
  return tombstoneJob(userId, id, 'cancelled')
}

export function deleteJobResult(userId: string, id: string) {
  return tombstoneJob(userId, id, 'deleted')
}
