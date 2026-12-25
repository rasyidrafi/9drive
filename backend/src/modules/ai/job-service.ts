import { workerTransaction, retryDelay } from '../workers/runtime.js'
import { Prisma, type RegisteredWorker } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { inputRendition } from './input-rendition.js'
import { loadTaxonomy } from './taxonomy/repository.js'
import { validateAgainstTaxonomy, type HierarchicalClassification } from './taxonomy/validate-result.js'
import { grantsSchema, isModelAgnostic, matchesGrant, permitsExecution, validFrameReferences, type Completion } from './tasks.js'
import { eligibleMediaSql, isVideo, mediaAllowsTask, videoGrantSql } from './media-task-policy.js'
import { issueToken, tokenHash } from './worker-auth.js'
import { activeCompressionStatuses, compressionDelay } from './compression.js'
import type { MediaSource } from '../media/version.js'

const LEASE_MS = 120_000
const MAX_ATTEMPTS = 3
const RECOVERY_BATCH = 32

type Tx = Prisma.TransactionClient
type FailureCode = 'UNSUPPORTED' | 'INVALID_INPUT' | 'TEMPORARY' | 'INFERENCE_FAILED'
export type LeaseAction =
  | { kind: 'renew' }
  | { kind: 'release' }
  | { kind: 'fail'; code: FailureCode; retryable: boolean }
  | { kind: 'complete'; result: Completion }

type IdRow = { id: string }
type Candidate = MediaSource & { fileId: string; jobId: string; task: string; modelId: string; modelRevision: string;
  priority: number; availableAt: Date; createdAt: Date; compressionDeadline: Date | null }
const CLAIM_PAGE = 64

export function invalidLease() {
  return new HttpError(409, 'LEASE_STALE', 'Lease is no longer valid.')
}

export function jobNotFound() {
  return new HttpError(404, 'NOT_FOUND', 'Resource not found.')
}

function invalidWorkerSession() {
  return new HttpError(401, 'WORKER_AUTH_INVALID', 'Worker authentication failed.')
}

function plusMs(date: Date, ms: number) {
  return new Date(date.getTime() + ms)
}

async function databaseTime(tx: Tx) {
  const [row] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  return row.ts
}


async function inWorkerTransaction<T>(authenticated: RegisteredWorker, run: (tx: Tx, worker: RegisteredWorker) => Promise<T>) {
  return workerTransaction(async (tx) => {
    // Serialize this worker's claims and lease actions with each other and with
    // session rotation, pause and revocation. Never hold the lock while polling.
    const [locked] = await tx.$queryRaw<IdRow[]>`
      SELECT id FROM workers WHERE id = ${authenticated.id} AND compressionGrants IS NULL FOR UPDATE
    `
    if (!locked) throw invalidWorkerSession()
    const worker = await tx.registeredWorker.findUniqueOrThrow({ where: { id: authenticated.id } })
    const [owner] = await tx.$queryRaw<{ status: string; role: string }[]>`
      SELECT status, role FROM users WHERE id = ${worker.userId} FOR SHARE
    `
    if (owner?.status !== 'active' || owner.role !== 'admin' || worker.status !== 'active' || worker.compressionGrants != null ||
        worker.userId !== authenticated.userId ||
        !worker.sessionHash || worker.sessionHash !== authenticated.sessionHash ||
        !worker.sessionExpiresAt || worker.sessionExpiresAt <= await databaseTime(tx)) {
      throw invalidWorkerSession()
    }
    return run(tx, worker)
  })
}

function claimableProfile(worker: RegisteredWorker) {
  // utf8mb4_bin columns: exact tasks match whole triples; model-agnostic
  // tasks match owner + task and bind the concrete grant at claim time.
  const profiles = grantsSchema.parse(worker.grants).map(({ task, modelId, modelRevision }) => isModelAgnostic(task)
    ? Prisma.sql`(j.task = ${task})`
    : Prisma.sql`(j.task = ${task} AND j.model_id = ${modelId} AND j.model_revision = ${modelRevision})`
  )
  return Prisma.sql`j.user_id = ${worker.userId} AND (${Prisma.join(profiles, ' OR ')})`
}

function retryData(job: { attempt: number; automaticRevoked: boolean }, at: Date, errorCode: string | null, retryable: boolean) {
  const status = job.automaticRevoked ? 'cancelled' : retryable && job.attempt < MAX_ATTEMPTS ? 'queued' : 'failed'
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

async function recoverExpired(tx: Tx, now: Date, worker?: RegisteredWorker) {
  // Do not filter by file status or attempt: even deleted inputs and exhausted
  // leases must be cleared. SKIP LOCKED lets other workers recover independently.
  const expired = await tx.$queryRaw<(IdRow & { attempt: number; leaseExpiresAt: Date; automaticRevoked: boolean; blockedVideo: boolean })[]>(Prisma.sql`
    SELECT j.id, j.attempt, j.lease_expires_at AS leaseExpiresAt, j.automatic_revoked AS automaticRevoked,
      (f.mime_type LIKE 'video/%' AND NOT ${eligibleMediaSql()}) AS blockedVideo
    FROM ai_jobs j JOIN files f ON f.id = j.file_id
    WHERE j.status = 'leased' AND j.lease_expires_at <= ${now}
      ${worker ? Prisma.sql`AND ${claimableProfile(worker)}` : Prisma.empty}
    ORDER BY j.lease_expires_at, j.id LIMIT ${RECOVERY_BATCH} FOR UPDATE OF j SKIP LOCKED
  `)
  for (const job of expired) {
    const retry = retryData(job, job.leaseExpiresAt, 'LEASE_EXPIRED', true)
    await tx.aiJob.update({ where: { id: job.id }, data: job.blockedVideo
      ? { ...retry, status: 'cancelled', errorCode: 'VIDEO_NOT_ALLOWED' } : retry })
  }
  return expired.length
}

// The background scheduler can use the same policy as request-time recovery.
export function reapExpiredJobLeases() {
  return workerTransaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`
      UPDATE ai_jobs j JOIN files f ON f.id = j.file_id
      SET j.status = 'cancelled', j.worker_id = NULL, j.lease_hash = NULL, j.lease_expires_at = NULL,
          j.frame_digests = NULL, j.error_code = 'VIDEO_NOT_ALLOWED', j.updated_at = UTC_TIMESTAMP(3)
      WHERE j.status IN ('queued','leased') AND f.mime_type LIKE 'video/%' AND NOT ${eligibleMediaSql()}
    `)
    return recoverExpired(tx, await databaseTime(tx))
  })
}

export function claimJob(authenticated: RegisteredWorker, signal: AbortSignal) {
  return inWorkerTransaction(authenticated, async (tx, worker) => {
    if (signal.aborted) return null
    const now = await databaseTime(tx)
    await recoverExpired(tx, now, worker)

    const active = await tx.aiJob.count({
      where: { workerId: worker.id, status: 'leased', leaseExpiresAt: { gt: now } },
    })
    if (active >= worker.maxConcurrency || signal.aborted) return null

    // With explicit cloud consent the scheduled worker exclusively owns classification.
    const route = worker.managedKey === 'cloud' ? Prisma.empty : Prisma.sql`
      AND (j.task <> 'image.classification' OR NOT EXISTS (
        SELECT 1 FROM workers c WHERE c.user_id = j.user_id AND c.managed_key = 'cloud' AND c.compressionGrants IS NULL
          AND c.status = 'active' AND c.cloud_config IS NOT NULL
      ))`
    // Page past delayed work without locking it or consuming attempts. A
    // page limit alone would permanently starve jobs behind a long review
    // backlog. Claim candidates are locked and checked again below.
    let cursor: Pick<Candidate, 'priority' | 'availableAt' | 'jobId'> | undefined
    let candidate: Candidate | undefined
    while (!signal.aborted) {
      const page: Candidate[] = await tx.$queryRaw<Candidate[]>(Prisma.sql`
        SELECT j.id AS jobId, j.file_id AS fileId, j.task, j.model_id AS modelId,
          j.model_revision AS modelRevision, j.priority, j.available_at AS availableAt,
          j.created_at AS createdAt, j.compressionDeadline,
          f.id, f.user_id AS userId, f.provider, f.connected_account_id AS connectedAccountId,
          f.provider_file_id AS providerFileId, f.checksum, f.size_bytes AS sizeBytes, f.mime_type AS mimeType
        FROM ai_jobs j STRAIGHT_JOIN files f ON f.id = j.file_id AND f.user_id = j.user_id
        WHERE ${claimableProfile(worker)} AND j.status = 'queued' AND j.available_at <= ${now}
          ${route} AND j.automatic_revoked = FALSE AND j.attempt < ${MAX_ATTEMPTS}
          AND f.status = 'active' AND ${eligibleMediaSql(worker.managedKey === 'cloud')}
          ${cursor ? Prisma.sql`AND (j.priority > ${cursor.priority} OR (j.priority = ${cursor.priority} AND
            (j.available_at > ${cursor.availableAt} OR (j.available_at = ${cursor.availableAt} AND j.id > ${cursor.jobId}))))` : Prisma.empty}
        ORDER BY j.priority, j.available_at, j.id LIMIT ${CLAIM_PAGE}
      `)
      if (!page.length) break
      const compressions = await tx.compressionJob.findMany({ where: { userId: worker.userId,
        fileId: { in: page.map(row => row.fileId) }, status: { in: [...activeCompressionStatuses] } },
        select: { fileId: true, userId: true, sourceVersion: true, status: true, createdAt: true } })
      for (const row of page) {
        cursor = row
        if (signal.aborted) return null
        if (compressionDelay(row, compressions, row, now)) continue

        // File before job, matching replacement and completion lock ordering.
        const [file] = await tx.$queryRaw<MediaSource[]>`
          SELECT id, user_id AS userId, provider, connected_account_id AS connectedAccountId,
            provider_file_id AS providerFileId, checksum, size_bytes AS sizeBytes, mime_type AS mimeType
          FROM files WHERE id = ${row.fileId} AND user_id = ${worker.userId}
            AND status = 'active' FOR SHARE SKIP LOCKED
        `
        if (!file || !mediaAllowsTask(file.mimeType, row.task)) continue
        const [locked] = await tx.$queryRaw<(Pick<Candidate, 'jobId' | 'task' | 'modelId' | 'modelRevision' | 'createdAt' | 'compressionDeadline'>)[]>(Prisma.sql`
          SELECT j.id AS jobId, j.task, j.model_id AS modelId, j.model_revision AS modelRevision,
            j.created_at AS createdAt, j.compressionDeadline FROM ai_jobs j
          WHERE j.id = ${row.jobId} AND j.file_id = ${file.id} AND ${claimableProfile(worker)}
            ${isVideo(file.mimeType) ? Prisma.sql`AND ${videoGrantSql(worker.managedKey === 'cloud')}` : Prisma.empty}
            AND j.status = 'queued' AND j.available_at <= ${now} AND j.automatic_revoked = FALSE
            AND j.attempt < ${MAX_ATTEMPTS} ${route} FOR UPDATE SKIP LOCKED
        `)
        if (!locked) continue
        const current = await tx.compressionJob.findMany({ where: { fileId: file.id, userId: worker.userId,
          status: { in: [...activeCompressionStatuses] } },
          select: { fileId: true, userId: true, sourceVersion: true, status: true, createdAt: true } })
        const delayed = compressionDelay(file, current, locked, await databaseTime(tx))
        if (delayed) {
          if (!locked.compressionDeadline) await tx.aiJob.update({ where: { id: locked.jobId }, data: { compressionDeadline: delayed.deadline } })
          continue
        }
        candidate = { ...row, ...locked, ...file }
        break
      }
      if (candidate || page.length < CLAIM_PAGE) break
    }
    if (!candidate || signal.aborted) return null

    // Bind the actual concrete grant. Exact match wins; same-task fallback
    // only for model-agnostic tasks, never for exact tasks.
    const grants = grantsSchema.parse(worker.grants)
    const bound = grants.find(grant => matchesGrant(grant, candidate)) ??
      (isModelAgnostic(candidate.task) ? grants.find(grant => grant.task === candidate.task) : undefined)
    if (!bound) throw invalidLease()

    // Jobs pin the taxonomy version at creation (enqueue/automation). Claim
    // never re-pins: the completion must validate against the version the job
    // was created under, even if the catalogue advanced while it queued.
    const leaseToken = issueToken()
    const leaseExpiresAt = plusMs(await databaseTime(tx), LEASE_MS)
    const leased = await tx.aiJob.update({
      where: { id: candidate.jobId },
      data: {
        status: 'leased', attempt: { increment: 1 }, workerId: worker.id, frameDigests: Prisma.DbNull,
        leaseHash: tokenHash(leaseToken), leaseExpiresAt, errorCode: null,
        executionModelId: bound.modelId, executionModelRevision: bound.modelRevision,
      },
      select: { id: true, attempt: true, task: true, modelId: true, modelRevision: true,
        executionModelId: true, executionModelRevision: true, taxonomyVersion: true },
    })
    if (!permitsExecution(worker, leased)) throw invalidLease()
    return {
      id: leased.id,
      attempt: leased.attempt,
      task: leased.task,
      modelId: bound.modelId,
      modelRevision: bound.modelRevision,
      // Only classification jobs carry a taxonomy pin; every other task must
      // not expose one on the worker wire (the SDK rejects it as a protocol error).
      ...(leased.task === 'image.classification' ? { taxonomyVersion: leased.taxonomyVersion } : {}),
      schemaVersion: 1,
      leaseToken,
      leaseExpiresAt: leaseExpiresAt.toISOString(),
      input: inputRendition(leased.task).descriptor,
    }
  })
}

export function actOnLease(authenticated: RegisteredWorker, id: string, rawToken: string, action: LeaseAction) {
  const hash = tokenHash(rawToken)
  return inWorkerTransaction(authenticated, async (tx, worker) => {
    const candidate = await tx.aiJob.findFirst({
      where: { id, workerId: worker.id, userId: worker.userId },
      select: { fileId: true, leaseHash: true },
    })
    if (!candidate) throw jobNotFound()
    if (candidate.leaseHash !== hash) throw invalidLease()

    // File before job, as when a file is hard-deleted and the jobs cascade.
    const [file] = await tx.$queryRaw<(IdRow & { mimeType: string })[]>`
      SELECT id, mime_type AS mimeType FROM files WHERE id = ${candidate.fileId} AND user_id = ${worker.userId}
      AND status = 'active' FOR SHARE
    `
    if (!file) throw jobNotFound()
    await tx.$queryRaw`SELECT id FROM ai_jobs WHERE id = ${id} FOR UPDATE`
    const job = await tx.aiJob.findUnique({ where: { id }, omit: { result: true } })
    if (!job || job.userId !== worker.userId || job.fileId !== file.id || !permitsExecution(worker, job) ||
        !mediaAllowsTask(file.mimeType, job.task) || (isVideo(file.mimeType) && (worker.managedKey === 'cloud' || !job.videoFaceConsent || job.automaticRevoked)) ||
        job.workerId !== worker.id || job.leaseHash !== hash) throw invalidLease()

    const now = await databaseTime(tx)
    const live = job.status === 'leased' && job.leaseExpiresAt && job.leaseExpiresAt > now
    if (action.kind === 'complete') {
      if (action.result.task !== job.task || !validFrameReferences(action.result, job.frameDigests)) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Result does not match leased task or frames.')
      }
      // Classification completions must validate against the taxonomy version
      // pinned at claim time for this job.
      if (job.task === 'image.classification') {
        let parsed: unknown
        try { parsed = JSON.parse(action.result.json) } catch { parsed = null }
        const doc = await loadTaxonomy(job.taxonomyVersion, tx)
        try {
          validateAgainstTaxonomy(doc, parsed as HierarchicalClassification)
        } catch {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Result does not match job task.')
        }
      }
      // Bind validated JSON as text in both paths. Prisma's Json round trip can
      // change the last digit of a float, breaking replay for long vectors.
      const { json } = action.result
      if (job.status === 'completed') {
        const [same] = await tx.$queryRaw<IdRow[]>`
          SELECT id FROM ai_jobs WHERE id = ${id} AND result = CAST(${json} AS JSON)
        `
        if (!same) throw invalidLease()
        return { status: 'completed' as const }
      }
      if (!live) throw invalidLease()
      await tx.$executeRaw`
        UPDATE ai_jobs SET status = 'completed', completed_at = ${now}, updated_at = ${now},
          lease_expires_at = NULL, error_code = NULL, result = CAST(${json} AS JSON)
        WHERE id = ${id}
      `
      return { status: 'completed' as const }
    }
    if (!live) throw invalidLease()
    if (action.kind === 'renew') {
      const leaseExpiresAt = plusMs(now, LEASE_MS)
      await tx.aiJob.update({ where: { id }, data: { leaseExpiresAt } })
      return { leaseExpiresAt: leaseExpiresAt.toISOString() }
    }
    const data = retryData(job, now, action.kind === 'fail' ? action.code : null,
      action.kind === 'release' || action.retryable)
    await tx.aiJob.update({ where: { id }, data })
    return { status: data.status }
  })
}
