import { Prisma, type RegisteredWorker } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import type { MediaSource } from '../media/version.js'
import { activeCompressionStatuses, compressionDelay } from './compression.js'
import { inputRendition } from './input-rendition.js'
import { databaseTime, plusMs } from './job-transaction.js'
import { eligibleMediaSql, isVideo, mediaAllowsTask, videoGrantSql } from './media-task-policy.js'
import { grantsSchema, isModelAgnostic, matchesGrant, permitsExecution } from './tasks.js'
import { issueToken, tokenHash } from './worker-auth.js'

export const LEASE_MS = 120_000
export const MAX_ATTEMPTS = 3
const CLAIM_PAGE = 64

type Tx = Prisma.TransactionClient
type Candidate = MediaSource & {
  fileId: string
  jobId: string
  task: string
  modelId: string
  modelRevision: string
  priority: number
  availableAt: Date
  createdAt: Date
  compressionDeadline: Date | null
}

export function invalidLease() {
  return new HttpError(HTTP.CONFLICT, 'LEASE_STALE', 'Lease is no longer valid.')
}

export function claimableProfile(worker: RegisteredWorker) {
  // DESIGN: Exact tasks match whole triples on utf8mb4_bin columns; model-agnostic tasks bind the concrete grant at claim time.
  const grants = grantsSchema.safeParse(worker.grants)
  if (!grants.success) return Prisma.sql`FALSE`
  const profiles = grants.data
    .map(({ task, modelId, modelRevision }) =>
      isModelAgnostic(task)
        ? Prisma.sql`(j.task = ${task})`
        : Prisma.sql`(j.task = ${task} AND j.model_id = ${modelId} AND j.model_revision = ${modelRevision})`,
    )
  return Prisma.sql`j.user_id = ${worker.userId} AND (${Prisma.join(profiles, ' OR ')})`
}

export async function acquireClaim(tx: Tx, { worker, now, signal }: ClaimSearch) {
  const active = await tx.aiJob.count({
    where: { workerId: worker.id, status: 'leased', leaseExpiresAt: { gt: now } },
  })
  if (active >= worker.maxConcurrency || isAborted(signal)) return null
  const candidate = await findClaimCandidate(tx, { worker, now, signal })
  if (candidate === null || isAborted(signal)) return null
  return await leaseCandidate(tx, { worker, candidate })
}

function isAborted(signal: AbortSignal) {
  return signal.aborted
}

function classificationRoute(worker: RegisteredWorker) {
  // WHY: With explicit cloud consent the scheduled worker exclusively owns classification.
  return worker.managedKey === 'cloud'
    ? Prisma.empty
    : Prisma.sql`
      AND (j.task <> 'image.classification' OR NOT EXISTS (
        SELECT 1 FROM workers c WHERE c.user_id = j.user_id AND c.managed_key = 'cloud' AND c.compressionGrants IS NULL
          AND c.status = 'active' AND c.cloud_config IS NOT NULL
      ))`
}

type ClaimCursor = Pick<Candidate, 'priority' | 'availableAt' | 'jobId'>
type ClaimSearch = { worker: RegisteredWorker; now: Date; signal: AbortSignal }
type ClaimQuery = Omit<ClaimSearch, 'signal'> & { route: Prisma.Sql }

function candidatePage(
  tx: Tx,
  { worker, now, route, cursor }: ClaimQuery & { cursor?: ClaimCursor },
) {
  return tx.$queryRaw<Candidate[]>(Prisma.sql`
        SELECT j.id AS jobId, j.file_id AS fileId, j.task, j.model_id AS modelId,
          j.model_revision AS modelRevision, j.priority, j.available_at AS availableAt,
          j.created_at AS createdAt, j.compressionDeadline,
          f.id, f.user_id AS userId, f.provider, f.connected_account_id AS connectedAccountId,
          f.provider_file_id AS providerFileId, f.checksum, f.size_bytes AS sizeBytes, f.mime_type AS mimeType
        FROM ai_jobs j STRAIGHT_JOIN files f ON f.id = j.file_id AND f.user_id = j.user_id
        WHERE ${claimableProfile(worker)} AND j.status = 'queued' AND j.available_at <= ${now}
          ${route} AND j.automatic_revoked = FALSE AND j.attempt < ${MAX_ATTEMPTS}
          AND f.status = 'active' AND ${eligibleMediaSql(worker.managedKey === 'cloud')}
          ${
            cursor
              ? Prisma.sql`AND (j.priority > ${cursor.priority} OR (j.priority = ${cursor.priority} AND
            (j.available_at > ${cursor.availableAt} OR (j.available_at = ${cursor.availableAt} AND j.id > ${cursor.jobId}))))`
              : Prisma.empty
          }
        ORDER BY j.priority, j.available_at, j.id LIMIT ${CLAIM_PAGE}
      `)
}

async function findClaimCandidate(tx: Tx, { worker, now, signal }: ClaimSearch) {
  const route = classificationRoute(worker)
  // WHY: Page past delayed work without locking it or consuming attempts, so a long review backlog cannot starve later jobs.
  let cursor: ClaimCursor | undefined
  let more = true
  while (more && !isAborted(signal)) {
    const page = await candidatePage(tx, { worker, now, route, cursor })
    if (page.length === 0) break
    more = page.length >= CLAIM_PAGE
    const compressions = await tx.compressionJob.findMany({
      where: {
        userId: worker.userId,
        fileId: { in: page.map((row) => row.fileId) },
        status: { in: [...activeCompressionStatuses] },
      },
      select: { fileId: true, userId: true, sourceVersion: true, status: true, createdAt: true },
    })
    for (const row of page) {
      if (isAborted(signal)) break
      if (compressionDelay({ file: row, compressions, job: row, now })) continue
      const candidate = await lockClaimCandidate(tx, { worker, now, route, row })
      if (candidate !== null) return candidate
    }
    cursor = page.at(-1)
  }
  return null
}

async function lockClaimCandidate(
  tx: Tx,
  { worker, now, route, row }: ClaimQuery & { row: Candidate },
) {
  // WHY: File before job, matching replacement and completion lock ordering.
  const files = await tx.$queryRaw<Array<MediaSource | null>>`
          SELECT id, user_id AS userId, provider, connected_account_id AS connectedAccountId,
            provider_file_id AS providerFileId, checksum, size_bytes AS sizeBytes, mime_type AS mimeType
          FROM files WHERE id = ${row.fileId} AND user_id = ${worker.userId}
            AND status = 'active' FOR SHARE SKIP LOCKED
        `
  const file = files.at(0)
  if (file == null || !mediaAllowsTask(file.mimeType, row.task)) return null
  const locks = await tx.$queryRaw<
    Array<Pick<
      Candidate,
      'jobId' | 'task' | 'modelId' | 'modelRevision' | 'createdAt' | 'compressionDeadline'
    > | null>
  >(Prisma.sql`
          SELECT j.id AS jobId, j.task, j.model_id AS modelId, j.model_revision AS modelRevision,
            j.created_at AS createdAt, j.compressionDeadline FROM ai_jobs j
          WHERE j.id = ${row.jobId} AND j.file_id = ${file.id} AND ${claimableProfile(worker)}
            ${isVideo(file.mimeType) ? Prisma.sql`AND ${videoGrantSql(worker.managedKey === 'cloud')}` : Prisma.empty}
            AND j.status = 'queued' AND j.available_at <= ${now} AND j.automatic_revoked = FALSE
            AND j.attempt < ${MAX_ATTEMPTS} ${route} FOR UPDATE SKIP LOCKED
        `)
  const locked = locks.at(0)
  if (locked == null) return null
  const current = await tx.compressionJob.findMany({
    where: {
      fileId: file.id,
      userId: worker.userId,
      status: { in: [...activeCompressionStatuses] },
    },
    select: { fileId: true, userId: true, sourceVersion: true, status: true, createdAt: true },
  })
  const delayed = compressionDelay({ file, compressions: current, job: locked, now: await databaseTime(tx) })
  if (delayed) {
    if (!locked.compressionDeadline)
      await tx.aiJob.update({
        where: { id: locked.jobId },
        data: { compressionDeadline: delayed.deadline },
      })
    return null
  }
  return { ...row, ...locked, ...file }
}

function bindExecutionGrant(worker: RegisteredWorker, candidate: Candidate) {
  // DESIGN: Exact match wins; same-task fallback only for model-agnostic tasks.
  const grants = grantsSchema.safeParse(worker.grants)
  if (!grants.success) throw invalidLease()
  const bound =
    grants.data.find((grant) => matchesGrant(grant, candidate)) ??
    (isModelAgnostic(candidate.task)
      ? grants.data.find((grant) => grant.task === candidate.task)
      : undefined)
  if (!bound) throw invalidLease()
  return bound
}

async function leaseCandidate(
  tx: Tx,
  { worker, candidate }: { worker: RegisteredWorker; candidate: Candidate },
) {
  const bound = bindExecutionGrant(worker, candidate)
  // WHY: Do not re-pin taxonomy at claim; the catalogue can advance while a job queues.
  const leaseToken = issueToken()
  const leaseExpiresAt = plusMs(await databaseTime(tx), LEASE_MS)
  const leased = await tx.aiJob.update({
    where: { id: candidate.jobId },
    data: {
      status: 'leased',
      attempt: { increment: 1 },
      workerId: worker.id,
      frameDigests: Prisma.DbNull,
      leaseHash: tokenHash(leaseToken),
      leaseExpiresAt,
      errorCode: null,
      executionModelId: bound.modelId,
      executionModelRevision: bound.modelRevision,
    },
    select: {
      id: true,
      attempt: true,
      task: true,
      modelId: true,
      modelRevision: true,
      executionModelId: true,
      executionModelRevision: true,
      taxonomyVersion: true,
    },
  })
  if (!permitsExecution(worker, leased)) throw invalidLease()
  return {
    id: leased.id,
    attempt: leased.attempt,
    task: leased.task,
    modelId: bound.modelId,
    modelRevision: bound.modelRevision,
    // WHY: The SDK rejects taxonomy pins on non-classification tasks.
    ...(leased.task === 'image.classification' ? { taxonomyVersion: leased.taxonomyVersion } : {}),
    schemaVersion: 1,
    leaseToken,
    leaseExpiresAt: leaseExpiresAt.toISOString(),
    input: inputRendition(leased.task).descriptor,
  }
}
