import { Prisma, type RegisteredWorker } from '@prisma/client'
import { allowsExecutor } from '../workers/executor-mode.js'
import { AI_SCHEMA_VERSION } from '../workers/v2.discovery.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { activeCompressionStatuses, compressionDelay } from './compression.js'
import { inputRendition } from './input-rendition.js'
import { databaseTime, plusMs } from './job-transaction.js'
import { eligibleMediaSql, videoGrantSql } from './media-task-policy-sql.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { getProfile, profileDigest } from './profile-catalog.js'
import { type ResultSource, resultSourceVersion } from './result-source.js'
import {
  builtinShouldYield,
  defersToBuiltin,
  isBuiltinAiWorker,
  parseRouting,
  permitsWorker,
  resolveRouting,
  routeForTask,
  type ResolvedRouting,
} from './routing.js'
import {
  type Grant,
  grantsSchema,
  isModelAgnostic,
  matchesGrant,
  permitsExecution,
  tasks,
} from './tasks.js'
import { issueToken, tokenHash } from './worker-auth.js'

export const LEASE_MS = 120_000
export const MAX_ATTEMPTS = 3
const CLAIM_PAGE = 64
const PREFERRED_ONLINE_MS = 120_000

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
  if (!allowsExecutor(isBuiltinAiWorker(worker))) return null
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

function classificationRoute(worker: RegisteredWorker, routing: ResolvedRouting) {
  // WHY: With explicit cloud consent the scheduled worker exclusively owns classification under the historical automatic rule.
  if (worker.managedKey === 'cloud' || !allowsExecutor(true)) return Prisma.empty
  if (routeForTask(routing, 'image.classification').mode !== 'automatic') return Prisma.empty
  return Prisma.sql`
      AND (j.task <> 'image.classification' OR NOT EXISTS (
        SELECT 1 FROM workers c WHERE c.user_id = j.user_id AND c.managed_key = 'cloud' AND c.compressionGrants IS NULL
          AND c.status = 'active' AND c.cloud_config IS NOT NULL
      ))`
}

function claimRoute(worker: RegisteredWorker, routing: ResolvedRouting) {
  const builtin = isBuiltinAiWorker(worker)
  const permitted = tasks.filter((task) =>
    permitsWorker(routeForTask(routing, task), { id: worker.id, builtin }),
  )
  const taskFilter =
    permitted.length === tasks.length
      ? Prisma.empty
      : permitted.length === 0
        ? Prisma.sql`AND FALSE`
        : Prisma.sql`AND j.task IN (${Prisma.join(permitted)})`
  return Prisma.sql`${taskFilter}${classificationRoute(worker, routing)}`
}

type PreferredRow = {
  id: string
  userId: string
  status: string
  managedKey: string | null
  grants: unknown
  maxConcurrency: number
  lastSeenAt: Date | null
  sessionHash?: string | null
  sessionExpiresAt?: Date | null
  compressionGrants?: unknown
  processingGrants?: unknown
}

function isAvailableWorker(row: PreferredRow, now: Date): boolean {
  if (row.status !== 'active') return false
  const seen = row.lastSeenAt
  if (seen instanceof Date && Number.isFinite(seen.getTime())) {
    return now.getTime() - seen.getTime() < PREFERRED_ONLINE_MS
  }
  if (seen != null) return false
  // WHY: A freshly enrolled session can claim before its first heartbeat updates lastSeenAt.
  return (
    typeof row.sessionHash === 'string' &&
    row.sessionHash !== '' &&
    row.sessionExpiresAt instanceof Date &&
    row.sessionExpiresAt > now
  )
}

function supportsCandidate(grant: Grant, job: Candidate) {
  return (
    grant.task === job.task &&
    (isModelAgnostic(job.task) || matchesGrant(grant, job))
  )
}

function preferredRowCanTake({
  row,
  side,
  job,
  now,
}: {
  row: PreferredRow
  side: 'builtin' | 'external'
  job: Candidate
  now: Date
}) {
  if (row.compressionGrants != null || row.processingGrants != null) return false
  if (!allowsExecutor(isBuiltinAiWorker(row))) return false
  if (isBuiltinAiWorker(row) !== (side === 'builtin')) return false
  if (!isAvailableWorker(row, now)) return false
  const grants = grantsSchema.safeParse(row.grants)
  if (!grants.success) return false
  if (!grants.data.some((grant) => supportsCandidate(grant, job))) return false
  if (!mediaAllowsTask(job.mimeType, job.task)) return false
  return !(isVideo(job.mimeType) && row.managedKey === 'cloud')
}

async function preferredHasCapacity(
  tx: Tx,
  { workerId, maxConcurrency, now }: { workerId: string; maxConcurrency: number; now: Date },
) {
  const limit = Number.isInteger(maxConcurrency) && maxConcurrency > 0 ? maxConcurrency : 1
  const active = await tx.aiJob.count({
    where: { workerId, status: 'leased', leaseExpiresAt: { gt: now } },
  })
  return active < limit
}

async function preferredWorkerCanTake(
  tx: Tx,
  {
    ownerId,
    side,
    job,
    now,
  }: { ownerId: string; side: 'builtin' | 'external'; job: Candidate; now: Date },
): Promise<boolean> {
  const rows = await tx.registeredWorker.findMany({
    where: { userId: ownerId, status: 'active' },
    select: {
      id: true,
      userId: true,
      status: true,
      managedKey: true,
      grants: true,
      maxConcurrency: true,
      lastSeenAt: true,
      sessionHash: true,
      sessionExpiresAt: true,
      compressionGrants: true,
      processingGrants: true,
    },
  })
  for (const row of rows) {
    if (row.userId !== ownerId) continue
    if (!preferredRowCanTake({ row, side, job, now })) continue
    if (
      await preferredHasCapacity(tx, {
        workerId: row.id,
        maxConcurrency: row.maxConcurrency,
        now,
      })
    ) {
      return true
    }
  }
  return false
}

async function yieldsToPreferred(
  tx: Tx,
  {
    worker,
    routing,
    job,
    now,
  }: { worker: RegisteredWorker; routing: ResolvedRouting; job: Candidate; now: Date },
): Promise<boolean> {
  const rule = routeForTask(routing, job.task)
  if (isBuiltinAiWorker(worker)) {
    return (
      builtinShouldYield(rule) &&
      (await preferredWorkerCanTake(tx, {
        ownerId: worker.userId,
        side: 'external',
        job,
        now,
      }))
    )
  }
  return (
    defersToBuiltin(rule) &&
    (await preferredWorkerCanTake(tx, {
      ownerId: worker.userId,
      side: 'builtin',
      job,
      now,
    }))
  )
}

type ClaimCursor = Pick<Candidate, 'priority' | 'availableAt' | 'jobId'>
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
          AND f.status = 'active' AND f.deleted_at IS NULL AND ${eligibleMediaSql(worker.managedKey === 'cloud')}
          AND (j.profile_id IS NULL OR EXISTS (SELECT 1 FROM ai_owner_profiles p
            WHERE p.user_id = j.user_id AND p.profile_id = j.profile_id AND p.disposition = 'available'))
          ${after}
        ORDER BY ${rank}, j.id LIMIT ${CLAIM_PAGE}
      `)
}

async function findClaimCandidate(tx: Tx, { worker, now, signal, routing }: ClaimSearch & { routing: ResolvedRouting }) {
  const route = claimRoute(worker, routing)
  // WHY: Page past delayed work without locking it or consuming attempts, so a long review backlog cannot starve later jobs.
  let cursor: ClaimCursor | undefined
  let more = true
  while (more && !isAborted(signal)) {
    const page = await candidatePage(tx, { worker, now, route, cursor })
    if (page.length === 0) break
    more = page.length >= CLAIM_PAGE
    const candidate = await firstEligible(tx, { page, worker, now, route, routing, signal })
    if (candidate !== null) return candidate
    cursor = page.at(-1)
  }
  return null
}

async function firstEligible(tx: Tx, { page, worker, now, route, routing, signal }: ClaimSearch & {
  page: Candidate[]; route: Prisma.Sql; routing: ResolvedRouting
}) {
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
      if (await yieldsToPreferred(tx, { worker, routing, job: row, now })) continue
      const candidate = await lockClaimCandidate(tx, { worker, now, route, routing, row })
      if (candidate !== null) return candidate
    }
  return null
}

async function lockClaimCandidate(
  tx: Tx,
  { worker, now, route, routing, row }: ClaimQuery & { routing: ResolvedRouting; row: Candidate },
) {
  // WHY: File before job, matching replacement and completion lock ordering.
  const files = await tx.$queryRaw<Array<ResultSource | null>>`
          SELECT f.id, f.user_id AS userId, f.provider, f.connected_account_id AS connectedAccountId,
            f.provider_file_id AS providerFileId, f.checksum, f.size_bytes AS sizeBytes, f.mime_type AS mimeType, f.compressedVersion
          FROM files f JOIN connected_accounts a ON a.id = f.connected_account_id AND a.user_id = f.user_id
          WHERE f.id = ${row.fileId} AND f.user_id = ${worker.userId}
            AND f.status = 'active' AND f.deleted_at IS NULL AND a.status = 'connected' FOR SHARE OF f, a SKIP LOCKED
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
            ${isVideo(file.mimeType) ? Prisma.sql`AND ${videoGrantSql(worker.managedKey === 'cloud')}` : Prisma.empty}
            AND j.status = 'queued' AND j.available_at <= ${now} AND j.automatic_revoked = FALSE
            AND j.attempt < ${MAX_ATTEMPTS} ${route} FOR UPDATE SKIP LOCKED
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
  const candidate = { ...row, ...locked, ...file }
  if (await yieldsToPreferred(tx, { worker, routing, job: candidate, now: lockedNow })) return null
  return candidate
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
