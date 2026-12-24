import { isDeepStrictEqual } from 'node:util'
import { Prisma, type AiWorker } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { issueToken, tokenHash } from './worker-auth.js'

const TASK = 'image.classification'
const LEASE_MS = 120_000
const MAX_ATTEMPTS = 3
const RECOVERY_BATCH = 32

type Tx = Prisma.TransactionClient
type Result = { labels: { label: string; score: number }[] }
type FailureCode = 'UNSUPPORTED' | 'INVALID_INPUT' | 'TEMPORARY' | 'INFERENCE_FAILED'
export type LeaseAction =
  | { kind: 'renew' }
  | { kind: 'release' }
  | { kind: 'fail'; code: FailureCode; retryable: boolean }
  | { kind: 'complete'; result: Result }

type IdRow = { id: string }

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

async function writeTransaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
    } catch (error) {
      if (attempt >= 3 || !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          !(error.code === 'P2034' || (error.code === 'P2010' && String(error.meta?.code) === '1213'))) throw error
    }
  }
}

async function inWorkerTransaction<T>(authenticated: AiWorker, run: (tx: Tx, worker: AiWorker) => Promise<T>) {
  return writeTransaction(async (tx) => {
    // Serialize this worker's claims and lease actions with each other and with
    // session rotation, pause and revocation. Never hold the lock while polling.
    const [locked] = await tx.$queryRaw<IdRow[]>`
      SELECT id FROM ai_workers WHERE id = ${authenticated.id} FOR UPDATE
    `
    if (!locked) throw invalidWorkerSession()
    const worker = await tx.aiWorker.findUniqueOrThrow({ where: { id: authenticated.id } })
    const [owner] = await tx.$queryRaw<{ status: string; role: string }[]>`
      SELECT status, role FROM users WHERE id = ${worker.userId} FOR SHARE
    `
    if (owner?.status !== 'active' || owner.role !== 'admin' || worker.status !== 'active' ||
        worker.userId !== authenticated.userId ||
        !worker.sessionHash || worker.sessionHash !== authenticated.sessionHash ||
        !worker.sessionExpiresAt || worker.sessionExpiresAt <= await databaseTime(tx)) {
      throw invalidWorkerSession()
    }
    return run(tx, worker)
  })
}

function exactProfile(worker: AiWorker) {
  // MySQL installations may use case-insensitive collation. Keep the indexed
  // comparisons, and also enforce the protocol's byte-exact profile pairing.
  return Prisma.sql`
    j.user_id = ${worker.userId} AND j.task = ${TASK} AND CAST(j.task AS BINARY) = CAST(${TASK} AS BINARY)
    AND j.model_id = ${worker.modelId} AND CAST(j.model_id AS BINARY) = CAST(${worker.modelId} AS BINARY)
    AND j.model_revision = ${worker.modelRevision}
    AND CAST(j.model_revision AS BINARY) = CAST(${worker.modelRevision} AS BINARY)
  `
}

function retryData(attempt: number, at: Date, errorCode: string | null, retryable: boolean) {
  const status = retryable && attempt < MAX_ATTEMPTS ? 'queued' : 'failed'
  return {
    status,
    availableAt: status === 'queued' ? plusMs(at, 5_000 * 2 ** Math.max(0, attempt - 1)) : at,
    workerId: null,
    leaseHash: null,
    leaseExpiresAt: null,
    errorCode,
  } as const
}

async function recoverExpired(tx: Tx, now: Date, worker?: AiWorker) {
  // Do not filter by file status or attempt: even deleted inputs and exhausted
  // leases must be cleared. SKIP LOCKED lets other workers recover independently.
  const expired = await tx.$queryRaw<(IdRow & { attempt: number; leaseExpiresAt: Date })[]>(Prisma.sql`
    SELECT j.id, j.attempt, j.lease_expires_at AS leaseExpiresAt
    FROM ai_jobs j
    WHERE j.status = 'leased' AND j.lease_expires_at <= ${now}
      ${worker ? Prisma.sql`AND ${exactProfile(worker)}` : Prisma.empty}
    ORDER BY j.lease_expires_at, j.id LIMIT ${RECOVERY_BATCH} FOR UPDATE OF j SKIP LOCKED
  `)
  for (const job of expired) {
    await tx.aiJob.update({ where: { id: job.id }, data: retryData(job.attempt, job.leaseExpiresAt, 'LEASE_EXPIRED', true) })
  }
  return expired.length
}

// The background scheduler can use the same policy as request-time recovery.
export function reapExpiredJobLeases() {
  return writeTransaction(async (tx) => recoverExpired(tx, await databaseTime(tx)))
}

export function claimJob(authenticated: AiWorker, signal: AbortSignal) {
  return inWorkerTransaction(authenticated, async (tx, worker) => {
    if (signal.aborted) return null
    const now = await databaseTime(tx)
    await recoverExpired(tx, now, worker)

    const active = await tx.aiJob.count({
      where: { workerId: worker.id, status: 'leased', leaseExpiresAt: { gt: now } },
    })
    if (active >= worker.maxConcurrency || signal.aborted) return null

    const [candidate] = await tx.$queryRaw<IdRow[]>(Prisma.sql`
      SELECT j.id FROM ai_jobs j
      STRAIGHT_JOIN files f ON f.id = j.file_id AND f.user_id = j.user_id
      WHERE ${exactProfile(worker)} AND j.status = 'queued' AND j.available_at <= ${now}
        AND j.attempt < ${MAX_ATTEMPTS} AND f.status = 'active' AND f.mime_type LIKE 'image/%'
      ORDER BY j.priority, j.available_at, j.id LIMIT 1
      FOR UPDATE OF j SKIP LOCKED FOR SHARE OF f SKIP LOCKED
    `)
    if (!candidate || signal.aborted) return null

    const leaseToken = issueToken()
    const leaseExpiresAt = plusMs(await databaseTime(tx), LEASE_MS)
    const leased = await tx.aiJob.update({
      where: { id: candidate.id },
      data: {
        status: 'leased', attempt: { increment: 1 }, workerId: worker.id,
        leaseHash: tokenHash(leaseToken), leaseExpiresAt, errorCode: null,
      },
      select: { id: true, attempt: true },
    })
    return {
      ...leased,
      task: TASK,
      schemaVersion: 1,
      modelId: worker.modelId,
      modelRevision: worker.modelRevision,
      leaseToken,
      leaseExpiresAt: leaseExpiresAt.toISOString(),
      input: { type: 'image', rendition: 'preview-384', mimeType: 'image/webp' },
    }
  })
}

export function actOnLease(authenticated: AiWorker, id: string, rawToken: string, action: LeaseAction) {
  const hash = tokenHash(rawToken)
  return inWorkerTransaction(authenticated, async (tx, worker) => {
    const candidate = await tx.aiJob.findFirst({
      where: { id, workerId: worker.id, userId: worker.userId },
      select: { fileId: true, leaseHash: true },
    })
    if (!candidate) throw jobNotFound()
    if (candidate.leaseHash !== hash) throw invalidLease()

    // File before job, as when a file is hard-deleted and the jobs cascade.
    const [file] = await tx.$queryRaw<IdRow[]>`
      SELECT id FROM files WHERE id = ${candidate.fileId} AND user_id = ${worker.userId}
      AND status = 'active' AND mime_type LIKE 'image/%' FOR SHARE
    `
    if (!file) throw jobNotFound()
    await tx.$queryRaw`SELECT id FROM ai_jobs WHERE id = ${id} FOR UPDATE`
    const job = await tx.aiJob.findUnique({ where: { id } })
    if (!job || job.userId !== worker.userId || job.fileId !== file.id || job.task !== TASK ||
        job.workerId !== worker.id || job.leaseHash !== hash || job.modelId !== worker.modelId ||
        job.modelRevision !== worker.modelRevision) throw invalidLease()

    const now = await databaseTime(tx)
    const live = job.status === 'leased' && job.leaseExpiresAt && job.leaseExpiresAt > now
    if (action.kind === 'complete') {
      // MySQL JSON has no negative zero. Canonicalize before storing or comparing.
      const result = { labels: action.result.labels.map(({ label, score }) => ({ label, score: score === 0 ? 0 : score })) }
      // Retain only the hash and worker identity as a receipt. A different result
      // or an earlier lease can never overwrite the accepted completion.
      if (job.status === 'completed' && isDeepStrictEqual(job.result, result)) return { status: 'completed' as const }
      if (!live) throw invalidLease()
      await tx.aiJob.update({
        where: { id },
        data: {
          status: 'completed', completedAt: now, leaseExpiresAt: null, errorCode: null, result,
        },
      })
      return { status: 'completed' as const }
    }
    if (!live) throw invalidLease()
    if (action.kind === 'renew') {
      const leaseExpiresAt = plusMs(now, LEASE_MS)
      await tx.aiJob.update({ where: { id }, data: { leaseExpiresAt } })
      return { leaseExpiresAt: leaseExpiresAt.toISOString() }
    }
    const data = retryData(job.attempt, now, action.kind === 'fail' ? action.code : null,
      action.kind === 'release' || action.retryable)
    await tx.aiJob.update({ where: { id }, data })
    return { status: data.status }
  })
}
