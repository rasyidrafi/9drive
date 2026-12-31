import { type AiJob, Prisma, type RegisteredWorker } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { retryDelay, workerTransaction } from '../workers/runtime.js'
import { acquireClaim, claimableProfile, invalidLease, LEASE_MS, MAX_ATTEMPTS } from './job-claim.js'
import { databaseTime, inWorkerTransaction, plusMs } from './job-transaction.js'
import { parseFrameSamplesForProfile } from './frame-samples.js'
import { eligibleMediaSql } from './media-task-policy-sql.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { findProfile, getProfile } from './profiles.js'
import { publishResult, replacementConflict, replayPublication } from './result-publication.js'
import { type ResultSource, resultSourceVersion } from './result-source.js'
import { type Completion, isModelAgnostic, permitsExecution, resultPayloads, taskSchema, validFrameReferences, validateProfileResult } from './tasks.js'
import { loadTaxonomy } from './taxonomy-repository.js'
import {
  type HierarchicalClassification,
  validateAgainstTaxonomy,
} from './taxonomy/validate-result.js'
import { tokenHash } from './worker-auth.js'

export { invalidLease } from './job-claim.js'

const RECOVERY_BATCH = 32
const MAX_LEASE_MINUTES = 30
const MS_PER_MINUTE = 60_000
export const MAX_LEASE_LIFETIME_MS = MAX_LEASE_MINUTES * MS_PER_MINUTE

type Tx = Prisma.TransactionClient
type FailureCode = 'UNSUPPORTED' | 'INVALID_INPUT' | 'TEMPORARY' | 'INFERENCE_FAILED'
export type LeaseAction =
  | { kind: 'renew'; progress?: { progressPercent: number | null; etaAt: Date | null } }
  | { kind: 'release' }
  | { kind: 'fail'; code: FailureCode; retryable: boolean }
  | { kind: 'complete'; result: unknown }

type IdRow = { id: string }

export function jobNotFound() {
  return new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
}

function retryData(
  job: { attempt: number; automaticRevoked: boolean; task: string },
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
    ...(status !== 'cancelled' && job.task === 'face.analysis'
      ? {} : { frameDigests: Prisma.DbNull }),
    leaseHash: null,
    leaseExpiresAt: null,
    scopeEpoch: null,
    errorCode: status === 'cancelled' ? null : errorCode,
  } as const
}

async function recoverExpired(tx: Tx, { now, worker }: { now: Date; worker?: RegisteredWorker }) {
  // WHY: Even deleted inputs and exhausted leases must be cleared. SKIP LOCKED lets other workers recover independently.
  const expired = await tx.$queryRaw<
    (IdRow & {
      attempt: number
      task: string
      leaseExpiresAt: Date
      automaticRevoked: boolean
      blockedVideo: boolean
    })[]
  >(Prisma.sql`
    SELECT j.id, j.attempt, j.lease_expires_at AS leaseExpiresAt, j.automatic_revoked AS automaticRevoked,
      j.task,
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
        ? { ...retry, status: 'cancelled', frameDigests: Prisma.DbNull, errorCode: 'VIDEO_NOT_ALLOWED' }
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
  { job, file }: { job: AiJob; file: ResultSource },
) {
  return (
    job.userId === worker.userId &&
    job.fileId === file.id &&
    job.workerId === worker.id &&
    job.sourceVersion === resultSourceVersion(file) &&
    permitsExecution(worker, job) &&
    mediaAllowsTask(file.mimeType, job.task) &&
    (!isVideo(file.mimeType) ||
      job.videoFaceConsent)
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
  const files = await tx.$queryRaw<ResultSource[]>`
      SELECT f.id, f.user_id AS userId, f.provider, f.connected_account_id AS connectedAccountId,
        f.provider_file_id AS providerFileId, f.checksum, f.size_bytes AS sizeBytes,
        f.mime_type AS mimeType, f.compressedVersion
      FROM files f JOIN connected_accounts a ON a.id = f.connected_account_id AND a.user_id = f.user_id
      WHERE f.id = ${candidate.fileId} AND f.user_id = ${worker.userId} AND f.status = 'active'
        AND f.deleted_at IS NULL AND f.provider = 's3' AND f.pending_sha256 IS NULL AND a.status = 'connected' FOR SHARE OF f, a
    `
  const file = files.at(0)
  if (file == null) throw jobNotFound()
  await tx.$queryRaw`SELECT id FROM ai_jobs WHERE id = ${id} FOR UPDATE`
  const job = await tx.aiJob.findUnique({ where: { id } })
  if (!job || !permitsLeaseAction(worker, { job, file }) || job.leaseHash !== hash)
    throw invalidLease()
  await requireLeaseProfile(tx, { job, video: isVideo(file.mimeType) })
  return job
}

async function requireLeaseProfile(tx: Tx, { job, video }: { job: AiJob; video: boolean }) {
  if (job.profileId === null && isModelAgnostic(job.task)) return
  const profile = findProfile(job)
  if (!profile || profile.id !== job.profileId || (video && !profile.video)) throw invalidLease()
  const owners = await tx.$queryRaw<{ scopeEpoch: number }[]>`
    SELECT scope_epoch AS scopeEpoch FROM ai_owner_profiles WHERE user_id = ${job.userId}
      AND profile_id = ${profile.id} AND disposition = 'available' FOR SHARE`
  const owner = owners.at(0)
  if (!owner || owner.scopeEpoch !== job.scopeEpoch) throw invalidLease()
}

function invalidResult() {
  return new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Result does not match leased task or frames.')
}

async function validateCompletion(
  tx: Tx,
  { job, result }: { job: AiJob; result: Completion },
) {
  const profile = job.profileId === null ? undefined : getProfile(job.profileId)
  if (job.profileId !== null && profile === undefined) throw invalidLease()
  const frames = parseFrameSamplesForProfile(job.frameDigests, profile)
  if (result.task !== job.task || frames.length === 0 || !validFrameReferences(result, { frameDigests: job.frameDigests, profile })) {
    throw invalidResult()
  }
  if (job.profileId !== null) validateBoundResult({ profileId: job.profileId, result, frameCount: frames.length })
  if (job.task !== 'image.classification') return
  // WHY: Validate classification against the job's pinned taxonomy, not the current catalogue.
  const doc = await loadTaxonomy(job.taxonomyVersion, tx)
  try {
    validateAgainstTaxonomy(doc, JSON.parse(result.json) as HierarchicalClassification)
  } catch {
    throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Result does not match job task.')
  }
}

function validateBoundResult({ profileId, result, frameCount }: { profileId: string; result: Completion; frameCount: number }) {
  const profile = getProfile(profileId)
  if (!profile) throw invalidLease()
  if (frameCount > profile.maxFrames) throw invalidResult()
  try { validateProfileResult(profile, result) } catch { throw invalidResult() }
}

function hasLiveLease(job: AiJob, now: Date) {
  return job.status === 'leased' && job.leaseExpiresAt != null && job.leaseExpiresAt > now
}

function renewedExpiry(job: AiJob, now: Date) {
  const limit = plusMs(job.startedAt ?? job.createdAt, MAX_LEASE_LIFETIME_MS)
  if (limit <= now) throw invalidLease()
  const requested = plusMs(now, LEASE_MS)
  return requested < limit ? requested : limit
}

async function completeLease(
  tx: Tx,
  { job, result: raw, now }: { job: AiJob; result: unknown; now: Date },
) {
  if (job.status !== 'completed' && !hasLiveLease(job, now)) throw invalidLease()
  const task = taskSchema.safeParse(job.task)
  if (!task.success) throw invalidLease()
  const parsed = resultPayloads[task.data].safeParse(raw)
  if (!parsed.success) throw invalidResult()
  const result = { task: task.data, json: JSON.stringify(parsed.data) }
  if (job.status === 'completed') {
    await replayPublication(tx, { job, result })
    return { status: 'completed' as const }
  }
  await validateCompletion(tx, { job, result })
  if (!await publishResult(tx, { job, result, now })) {
    const data = retryData(job, { at: now, errorCode: 'AI_REPLACEMENT_STALE', retryable: false })
    await tx.aiJob.update({ where: { id: job.id }, data })
    return { staleReplacement: true } as const
  }
  return { status: 'completed' as const }
}

export async function actOnLease(
  authenticated: RegisteredWorker,
  { id, rawToken, action }: { id: string; rawToken: string; action: LeaseAction },
) {
  const hash = tokenHash(rawToken)
  const response = await inWorkerTransaction(authenticated, async (tx, worker) => {
    const job = await lockLease(tx, { worker, id, hash })
    const now = await databaseTime(tx)
    if (job.automaticRevoked && (action.kind === 'complete' || action.kind === 'renew')) throw invalidLease()
    if (action.kind === 'complete')
      return await completeLease(tx, { job, result: action.result, now })
    if (!hasLiveLease(job, now)) throw invalidLease()
    if (action.kind === 'renew') {
      const leaseExpiresAt = renewedExpiry(job, now)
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
  if ('staleReplacement' in response) throw replacementConflict()
  return response
}
