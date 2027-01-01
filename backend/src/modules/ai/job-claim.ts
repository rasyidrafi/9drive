import { Prisma, type RegisteredWorker } from '@prisma/client'
import { AI_SCHEMA_VERSION } from '../workers/v2.discovery.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { activeCompressionStatuses, compressionDelay } from './compression.js'
import { notWaitingForCompression } from './compression-claim-sql.js'
import { preparedInputReady } from './prepared-input-admission.js'
import { inputRendition } from './input-rendition.js'
import { databaseTime, plusMs } from './job-transaction.js'
import { eligibleMediaSql, videoGrantSql } from './media-task-policy-sql.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { getProfile, profileDigest } from './profile-catalog.js'
import { type ResultSource, resultSourceVersion } from './result-source.js'
import {
  parseRouting,
  externalMayClaim,
  resolveRouting,
  routeForTask,
  type ResolvedRouting,
} from './routing.js'
import {
  grantsSchema,
  isModelAgnostic,
  matchesGrant,
  permitsExecution,
  tasks,
} from './tasks.js'
import { issueToken, tokenHash } from './worker-auth.js'

export const LEASE_MS = 120_000
export const MAX_ATTEMPTS = 3
const CLAIM_PAGE = 16
const MAX_CLAIM_CURSORS = 1024
const CLAIM_CURSOR_TTL_MS = 60_000

type Tx = Prisma.TransactionClient
type Candidate = ResultSource & {
  fileId: string
  jobId: string
  task: string
  modelId: string
  modelRevision: string
  profileId: string | null
  sourceVersion: string | null
  scopeEpoch: number | null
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
        ? Prisma.sql`(j.task = ${task} AND j.profile_id IS NULL)`
        : Prisma.sql`(j.task = ${task} AND j.model_id = ${modelId} AND j.model_revision = ${modelRevision})`,
    )
  return Prisma.sql`j.user_id = ${worker.userId} AND (${Prisma.join(profiles, ' OR ')})`
}

async function ownerRouting(tx: Tx, userId: string): Promise<ResolvedRouting> {
  const row = await tx.workerPolicy.findUnique({ where: { userId }, select: { routing: true } })
  return resolveRouting(parseRouting(row?.routing))
}

export async function acquireClaim(tx: Tx, { worker, now, signal }: ClaimSearch) {
  if (worker.managedKey !== null || worker.status !== 'active' || worker.id === 'builtin') return null
  const active = await tx.aiJob.count({
    where: { workerId: worker.id, status: 'leased', leaseExpiresAt: { gt: now } },
  })
  if (active >= worker.maxConcurrency || isAborted(signal)) return null
  const routing = await ownerRouting(tx, worker.userId)
  const candidate = await findClaimCandidate(tx, { worker, now, signal, routing })
  if (candidate === null || isAborted(signal)) return null
  return await leaseCandidate(tx, { worker, candidate })
}

function isAborted(signal: AbortSignal) {
  return signal.aborted
}

function claimRoute(worker: RegisteredWorker, routing: ResolvedRouting) {
  const permitted = tasks.filter(task =>
    externalMayClaim(routeForTask(routing, task), worker.id),
  )
  return permitted.length === tasks.length ? Prisma.empty : permitted.length === 0
    ? Prisma.sql`AND FALSE` : Prisma.sql`AND j.task IN (${Prisma.join(permitted)})`
}

type ClaimCursor = Pick<Candidate, 'priority' | 'availableAt' | 'jobId'>
const claimCursors = new Map<string, { cursor: ClaimCursor; expiresAt: number }>()
const PRIORITY_STEP_SECONDS = 60
type ClaimSearch = { worker: RegisteredWorker; now: Date; signal: AbortSignal }
type ClaimQuery = Omit<ClaimSearch, 'signal'> & { route: Prisma.Sql }

function candidatePage(
  tx: Tx,
  { worker, now, route, cursor }: ClaimQuery & { cursor?: ClaimCursor },
) {
  // WHY: Lower priorities win first, but each minute of waiting offsets one priority step.
  const rank = Prisma.sql`TIMESTAMPADD(SECOND, j.priority * ${PRIORITY_STEP_SECONDS}, j.available_at)`
  const after = cursor ? Prisma.sql`AND (${rank}, j.id) > (TIMESTAMPADD(SECOND, ${cursor.priority * PRIORITY_STEP_SECONDS}, ${cursor.availableAt}), ${cursor.jobId})` : Prisma.empty
  return tx.$queryRaw<Candidate[]>(Prisma.sql`
        SELECT j.id AS jobId, j.file_id AS fileId, j.task, j.model_id AS modelId,
          j.model_revision AS modelRevision, j.profile_id AS profileId, j.source_version AS sourceVersion,
          j.scope_epoch AS scopeEpoch, j.priority, j.available_at AS availableAt,
          j.created_at AS createdAt, j.compressionDeadline,
          f.id, f.user_id AS userId, f.provider, f.connected_account_id AS connectedAccountId,
          f.provider_file_id AS providerFileId, f.checksum, f.size_bytes AS sizeBytes, f.mime_type AS mimeType,
          f.compressedVersion
        FROM ai_jobs j STRAIGHT_JOIN files f ON f.id = j.file_id AND f.user_id = j.user_id
        JOIN connected_accounts a ON a.id = f.connected_account_id AND a.user_id = f.user_id AND a.status = 'connected'
        WHERE ${claimableProfile(worker)} AND j.status = 'queued' AND j.available_at <= ${now}
          ${route} AND j.automatic_revoked = FALSE AND j.attempt < ${MAX_ATTEMPTS}
          AND f.status = 'active' AND f.deleted_at IS NULL AND f.provider = 's3' AND f.pending_sha256 IS NULL AND ${eligibleMediaSql()}
          AND (j.profile_id IS NULL OR EXISTS (SELECT 1 FROM ai_owner_profiles p
            WHERE p.user_id = j.user_id AND p.profile_id = j.profile_id AND p.disposition = 'available'))
          AND ${notWaitingForCompression(now)} AND ${preparedInputReady}
          ${after}
        ORDER BY ${rank}, j.id LIMIT ${CLAIM_PAGE}
      `)
}

async function findClaimCandidate(tx: Tx, { worker, now, signal, routing }: ClaimSearch & { routing: ResolvedRouting }) {
  const route = claimRoute(worker, routing)
  const resume = claimCursors.get(worker.id)
  claimCursors.delete(worker.id)
  const cursor = resume && resume.expiresAt > now.getTime() ? resume.cursor : undefined
  const page = await candidatePage(tx, { worker, now, route, cursor })
  for (const row of page) {
    if (isAborted(signal)) return null
    const candidate = await lockClaimCandidate(tx, { worker, now, route, row })
    if (candidate !== null) return candidate
  }
  /* WHY: Bound per-transaction work even when final checks fail.
   * Resume on the next claim, then wrap at the end of the queue. */
  const last = page.at(-1)
  if (last && page.length === CLAIM_PAGE) {
    if (claimCursors.size >= MAX_CLAIM_CURSORS) {
      const oldest = claimCursors.keys().next().value
      if (oldest !== undefined) claimCursors.delete(oldest)
    }
    const { priority, availableAt, jobId } = last
    claimCursors.set(worker.id, { cursor: { priority, availableAt, jobId }, expiresAt: now.getTime() + CLAIM_CURSOR_TTL_MS })
  }
  return null
}

async function lockClaimCandidate(
  tx: Tx,
  { worker, now, route, row }: ClaimQuery & { row: Candidate },
) {
  // WHY: File before job, matching replacement and completion lock ordering.
  const files = await tx.$queryRaw<Array<ResultSource | null>>`
          SELECT f.id, f.user_id AS userId, f.provider, f.connected_account_id AS connectedAccountId,
            f.provider_file_id AS providerFileId, f.checksum, f.size_bytes AS sizeBytes, f.mime_type AS mimeType, f.compressedVersion
          FROM files f JOIN connected_accounts a ON a.id = f.connected_account_id AND a.user_id = f.user_id
          WHERE f.id = ${row.fileId} AND f.user_id = ${worker.userId}
            AND f.status = 'active' AND f.deleted_at IS NULL AND f.provider = 's3' AND f.pending_sha256 IS NULL AND a.status = 'connected' FOR SHARE OF f, a SKIP LOCKED
        `
  const file = files.at(0)
  if (file == null || !mediaAllowsTask(file.mimeType, row.task)) return null
  const locks = await tx.$queryRaw<
    Array<Pick<
      Candidate,
      'jobId' | 'task' | 'modelId' | 'modelRevision' | 'profileId' | 'sourceVersion' | 'scopeEpoch' | 'createdAt' | 'compressionDeadline'
    > | null>
  >(Prisma.sql`
          SELECT j.id AS jobId, j.task, j.model_id AS modelId, j.model_revision AS modelRevision,
            j.profile_id AS profileId, j.source_version AS sourceVersion, j.scope_epoch AS scopeEpoch,
            j.created_at AS createdAt, j.compressionDeadline FROM ai_jobs j
          WHERE j.id = ${row.jobId} AND j.file_id = ${file.id} AND ${claimableProfile(worker)}
            ${isVideo(file.mimeType) ? Prisma.sql`AND ${videoGrantSql()}` : Prisma.empty}
            AND j.status = 'queued' AND j.available_at <= ${now} AND j.automatic_revoked = FALSE
            AND j.attempt < ${MAX_ATTEMPTS} ${route} AND ${preparedInputReady} FOR UPDATE SKIP LOCKED
        `)
  const locked = locks.at(0)
  if (locked == null) return null
  if (!await claimableScope(tx, { job: locked, file })) return null
  const current = await tx.compressionJob.findMany({
    where: {
      fileId: file.id,
      userId: worker.userId,
      status: { in: [...activeCompressionStatuses] },
    },
    select: { fileId: true, userId: true, sourceVersion: true, status: true, createdAt: true },
  })
  const lockedNow = await databaseTime(tx)
  const delayed = compressionDelay({ file, compressions: current, job: locked, now: lockedNow })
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

async function claimableScope(tx: Tx, { job, file }: {
  job: Pick<Candidate, 'jobId' | 'profileId' | 'sourceVersion' | 'task' | 'modelId' | 'modelRevision' | 'scopeEpoch'>
  file: ResultSource
}) {
  if (job.sourceVersion !== null && job.sourceVersion !== resultSourceVersion(file)) {
    await tx.aiJob.update({ where: { id: job.jobId }, data: { status: 'failed', errorCode: 'SOURCE_CHANGED', frameDigests: Prisma.DbNull } })
    return false
  }
  if (job.profileId === null) return isModelAgnostic(job.task)
  const spec = getProfile(job.profileId)
  if (!spec || !matchesGrant(spec, job) || (isVideo(file.mimeType) && !spec.video)) return false
  const scopes = await tx.$queryRaw<{ scopeEpoch: number }[]>`
    SELECT scope_epoch AS scopeEpoch FROM ai_owner_profiles WHERE user_id = ${file.userId}
      AND profile_id = ${spec.id} AND disposition = 'available' FOR SHARE`
  const scope = scopes.at(0)
  if (!scope) return false
  job.scopeEpoch = scope.scopeEpoch
  return true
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
  const startedAt = await databaseTime(tx)
  const leaseExpiresAt = plusMs(startedAt, LEASE_MS)
  const leased = await tx.aiJob.update({
    where: { id: candidate.jobId },
    data: {
      status: 'leased',
      startedAt, progressPercent: null, etaAt: null,
      attempt: { increment: 1 },
      workerId: worker.id,
      // WHY: Retries must reproduce the original adaptive frame selection.
      ...(candidate.task === 'face.analysis' ? {} : { frameDigests: Prisma.DbNull }),
      leaseHash: tokenHash(leaseToken),
      leaseExpiresAt,
      errorCode: null,
      executionModelId: bound.modelId,
      executionModelRevision: bound.modelRevision,
      sourceVersion: resultSourceVersion(candidate),
      scopeEpoch: candidate.scopeEpoch,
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
      profileId: true,
    },
  })
  if (!permitsExecution(worker, leased)) throw invalidLease()
  const profile = leased.profileId === null ? undefined : getProfile(leased.profileId)
  if (leased.profileId !== null && !profile) throw invalidLease()
  return {
    id: leased.id,
    attempt: leased.attempt,
    task: leased.task,
    modelId: bound.modelId,
    modelRevision: bound.modelRevision,
    // WHY: The SDK rejects taxonomy pins on non-classification tasks.
    ...(leased.task === 'image.classification' ? { taxonomyVersion: leased.taxonomyVersion } : {}),
    ...(profile === undefined ? {} : { profileDigest: profileDigest(profile) }),
    schemaVersion: AI_SCHEMA_VERSION,
    leaseToken,
    leaseExpiresAt: leaseExpiresAt.toISOString(),
    input: inputRendition(leased.task, profile).descriptor,
  }
}
