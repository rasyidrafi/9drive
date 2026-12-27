import { type AiJob, Prisma, type RegisteredWorker } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { retryDelay, workerTransaction } from '../workers/runtime.js'
import { acquireClaim, claimableProfile, invalidLease, LEASE_MS, MAX_ATTEMPTS } from './job-claim.js'
import { databaseTime, inWorkerTransaction, plusMs } from './job-transaction.js'
import { eligibleMediaSql, isVideo, mediaAllowsTask } from './media-task-policy.js'
import { type Completion, permitsExecution, validFrameReferences } from './tasks.js'
import { loadTaxonomy } from './taxonomy-repository.js'
import {
  type HierarchicalClassification,
  validateAgainstTaxonomy,
} from './taxonomy/validate-result.js'
import { tokenHash } from './worker-auth.js'

export { invalidLease } from './job-claim.js'

const RECOVERY_BATCH = 32

type Tx = Prisma.TransactionClient
type FailureCode = 'UNSUPPORTED' | 'INVALID_INPUT' | 'TEMPORARY' | 'INFERENCE_FAILED'
export type LeaseAction =
  | { kind: 'renew'; progress?: { progressPercent: number | null; etaAt: Date | null } }
  | { kind: 'release' }
  | { kind: 'fail'; code: FailureCode; retryable: boolean }
  | { kind: 'complete'; result: Completion }

type IdRow = { id: string }

export function jobNotFound() {
  return new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
}

function retryData(
  job: { attempt: number; automaticRevoked: boolean },
  { at, errorCode, retryable }: { at: Date; errorCode: string | null; retryable: boolean },
) {
  const status = job.automaticRevoked
    ? 'cancelled'
    : retryable && job.attempt < MAX_ATTEMPTS
      ? 'queued'
      : 'failed'
  return {
    status,
    availableAt: status === 'queued' ? plusMs(at, retryDelay(job.attempt)) : at,
    workerId: null,
    frameDigests: Prisma.DbNull,
    leaseHash: null,
    leaseExpiresAt: null,
    errorCode: status === 'cancelled' ? null : errorCode,
  } as const
}

async function recoverExpired(tx: Tx, { now, worker }: { now: Date; worker?: RegisteredWorker }) {
  // WHY: Even deleted inputs and exhausted leases must be cleared. SKIP LOCKED lets other workers recover independently.
  const expired = await tx.$queryRaw<
    (IdRow & {
      attempt: number
      leaseExpiresAt: Date
      automaticRevoked: boolean
      blockedVideo: boolean
    })[]
  >(Prisma.sql`
    SELECT j.id, j.attempt, j.lease_expires_at AS leaseExpiresAt, j.automatic_revoked AS automaticRevoked,
      (f.mime_type LIKE 'video/%' AND NOT ${eligibleMediaSql()}) AS blockedVideo
    FROM ai_jobs j JOIN files f ON f.id = j.file_id
    WHERE j.status = 'leased' AND j.lease_expires_at <= ${now}
      ${worker ? Prisma.sql`AND ${claimableProfile(worker)}` : Prisma.empty}
    ORDER BY j.lease_expires_at, j.id LIMIT ${RECOVERY_BATCH} FOR UPDATE OF j SKIP LOCKED
  `)
  for (const job of expired) {
    const retry = retryData(job, {
      at: job.leaseExpiresAt,
      errorCode: 'LEASE_EXPIRED',
      retryable: true,
    })
    await tx.aiJob.update({
      where: { id: job.id },
      data: job.blockedVideo
        ? { ...retry, status: 'cancelled', errorCode: 'VIDEO_NOT_ALLOWED' }
        : retry,
    })
  }
  return expired.length
}

export function reapExpiredJobLeases() {
  return workerTransaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`
      UPDATE ai_jobs j JOIN files f ON f.id = j.file_id
      SET j.status = 'cancelled', j.worker_id = NULL, j.lease_hash = NULL, j.lease_expires_at = NULL,
          j.frame_digests = NULL, j.error_code = 'VIDEO_NOT_ALLOWED', j.updated_at = UTC_TIMESTAMP(3)
      WHERE j.status IN ('queued','leased') AND f.mime_type LIKE 'video/%' AND NOT ${eligibleMediaSql()}
    `)
    return await recoverExpired(tx, { now: await databaseTime(tx) })
  })
}

export function claimJob(authenticated: RegisteredWorker, signal: AbortSignal) {
  return inWorkerTransaction(authenticated, async (tx, worker) => {
    if (signal.aborted) return null
    const now = await databaseTime(tx)
    await recoverExpired(tx, { now, worker })

    return await acquireClaim(tx, { worker, now, signal })
  })
}

function permitsLeaseAction(
  worker: RegisteredWorker,
  { job, file }: { job: Omit<AiJob, 'result'>; file: { id: string; mimeType: string } },
) {
  return (
    job.userId === worker.userId &&
    job.fileId === file.id &&
    job.workerId === worker.id &&
    permitsExecution(worker, job) &&
    mediaAllowsTask(file.mimeType, job.task) &&
    (!isVideo(file.mimeType) ||
      (worker.managedKey !== 'cloud' && job.videoFaceConsent && !job.automaticRevoked))
  )
}

async function lockLease(
  tx: Tx,
  { worker, id, hash }: { worker: RegisteredWorker; id: string; hash: string },
) {
  const candidate = await tx.aiJob.findFirst({
    where: { id, workerId: worker.id, userId: worker.userId },
    select: { fileId: true, leaseHash: true },
  })
  if (!candidate) throw jobNotFound()
  if (candidate.leaseHash !== hash) throw invalidLease()

  // WHY: Lock file before job, matching hard deletion and its job cascade.
  const files = await tx.$queryRaw<Array<(IdRow & { mimeType: string }) | null>>`
      SELECT id, mime_type AS mimeType FROM files WHERE id = ${candidate.fileId} AND user_id = ${worker.userId}
      AND status = 'active' FOR SHARE
    `
  const file = files.at(0)
  if (file == null) throw jobNotFound()
  await tx.$queryRaw`SELECT id FROM ai_jobs WHERE id = ${id} FOR UPDATE`
  const job = await tx.aiJob.findUnique({ where: { id }, omit: { result: true } })
  if (!job || !permitsLeaseAction(worker, { job, file }) || job.leaseHash !== hash)
    throw invalidLease()
  return job
}

async function validateCompletion(
  tx: Tx,
  { job, result }: { job: Omit<AiJob, 'result'>; result: Completion },
) {
  if (result.task !== job.task || !validFrameReferences(result, job.frameDigests)) {
    throw new HttpError(
      HTTP.BAD_REQUEST,
      'VALIDATION_ERROR',
      'Result does not match leased task or frames.',
    )
  }
  // WHY: Validate classification against the job's pinned taxonomy, not the current catalogue.
  if (job.task === 'image.classification') {
    let parsed: unknown
    try {
      parsed = JSON.parse(result.json)
    } catch {
      parsed = null
    }
    const doc = await loadTaxonomy(job.taxonomyVersion, tx)
    try {
      validateAgainstTaxonomy(doc, parsed as HierarchicalClassification)
    } catch {
      throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Result does not match job task.')
    }
  }
}

function hasLiveLease(job: Omit<AiJob, 'result'>, now: Date) {
  return job.status === 'leased' && job.leaseExpiresAt != null && job.leaseExpiresAt > now
}

async function completeLease(
  tx: Tx,
  { job, result, now }: { job: Omit<AiJob, 'result'>; result: Completion; now: Date },
) {
  await validateCompletion(tx, { job, result })
  // WHY: Bind JSON as text; Prisma's JSON round trip can round floats and break long-vector replay.
  const { json } = result
  const { id } = job
  if (job.status === 'completed') {
    const same = await tx.$queryRaw<Array<IdRow | null>>`
          SELECT id FROM ai_jobs WHERE id = ${id} AND result = CAST(${json} AS JSON)
        `
    if (same.at(0) == null) throw invalidLease()
    return { status: 'completed' as const }
  }
  if (!hasLiveLease(job, now)) throw invalidLease()
  await tx.$executeRaw`
        UPDATE ai_jobs SET status = 'completed', completed_at = ${now}, updated_at = ${now},
          lease_expires_at = NULL, error_code = NULL, result = CAST(${json} AS JSON)
        WHERE id = ${id}
      `
  return { status: 'completed' as const }
}

export function actOnLease(
  authenticated: RegisteredWorker,
  { id, rawToken, action }: { id: string; rawToken: string; action: LeaseAction },
) {
  const hash = tokenHash(rawToken)
  return inWorkerTransaction(authenticated, async (tx, worker) => {
    const job = await lockLease(tx, { worker, id, hash })
    const now = await databaseTime(tx)
    if (action.kind === 'complete')
      return await completeLease(tx, { job, result: action.result, now })
    if (!hasLiveLease(job, now)) throw invalidLease()
    if (action.kind === 'renew') {
      const leaseExpiresAt = plusMs(now, LEASE_MS)
      await tx.aiJob.update({ where: { id }, data: { leaseExpiresAt, ...action.progress } })
      return { leaseExpiresAt: leaseExpiresAt.toISOString() }
    }
    const data = retryData(job, {
      at: now,
      errorCode: action.kind === 'fail' ? action.code : null,
      retryable: action.kind === 'release' || action.retryable,
    })
    await tx.aiJob.update({ where: { id }, data })
    return { status: data.status }
  })
}
