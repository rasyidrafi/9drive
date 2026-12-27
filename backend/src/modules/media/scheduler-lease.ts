import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { File, MediaJob, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { retryDelay, workerTransaction } from '../workers/runtime.js'
import { assertWorker } from './auth.js'
import { profileVersion } from './profile.js'
import { taskFor } from './queue.js'
import { MAX_ATTEMPTS } from './scheduler-routing.js'
import { isMediaTask, leaseDigest, type MediaClaim, type MediaTask, type WorkerIdentity } from './types.js'
import { sourceVersion } from './version.js'

export type Tx = Prisma.TransactionClient
type JobWithFile = MediaJob & { file: File }
type Id = { id: string }
type LeaseAccess = { worker: WorkerIdentity; id: string; lease: string }
type RecoveryCursor = { id: string; leaseExpiresAt: Date }

const RECOVERY_BATCH = 32
const IMAGE_LEASE_MS = 60_000
const VIDEO_LEASE_MS = 180_000
const COOLDOWN_STREAK_RESET_MS = 300_000
const MAX_CONSECUTIVE_FAILURES = 100
const LEASE_TOKEN_BYTES = 32
const MAX_LEASE_TOKEN_LENGTH = 512

/* WHY: A runtime row serializes built-in capacity and cooldown across API processes without inventing a user. */
const BUILTIN_LOCK = 'builtin'

function stale() { return new HttpError(HTTP.CONFLICT, 'LEASE_STALE', 'Lease is no longer valid.') }
export function denied() { return new HttpError(HTTP.UNAUTHORIZED, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.') }
export function isBuiltin(worker: WorkerIdentity) { return worker.id === BUILTIN_LOCK && worker.userId === null }
export function addMs(date: Date, ms: number) { return new Date(date.getTime() + ms) }
function leaseMs(task: MediaTask) { return task === 'image.thumbnail' ? IMAGE_LEASE_MS : VIDEO_LEASE_MS }

export async function databaseTime(db: Pick<Tx, '$queryRaw'>): Promise<Date> {
  const [row] = await db.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  return row.ts
}

async function builtinLock(tx: Tx) {
  await tx.$executeRaw`
    INSERT INTO media_runtime (id, failures) VALUES (${BUILTIN_LOCK}, 0)
    ON DUPLICATE KEY UPDATE id = VALUES(id)
  `
  return await tx.mediaRuntime.findUniqueOrThrow({ where: { id: BUILTIN_LOCK } })
}

export async function lockWorker(tx: Tx, worker: WorkerIdentity): Promise<void> {
  if (isBuiltin(worker)) {
    await builtinLock(tx)
    return
  }
  if (typeof worker.userId !== 'string' || worker.userId === '' || worker.id === BUILTIN_LOCK) throw denied()
  const rows = await tx.$queryRaw<Id[]>`SELECT id FROM workers WHERE id = ${worker.id} FOR UPDATE`
  if (rows.length === 0) throw denied()
  /* WHY: Pin the owner's status and role as well as the worker's grants and status. */
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${worker.userId} FOR SHARE`
}

function cooldownState({ until, failures }: { until: Date | null; failures: number }, at: Date) {
  const previous = until !== null && at.getTime() - until.getTime() < COOLDOWN_STREAK_RESET_MS ? failures : 0
  const count = Math.min(MAX_CONSECUTIVE_FAILURES, previous + 1)
  return { failures: count, until: addMs(at, retryDelay(count)) }
}

async function coolWorker(tx: Tx, { workerId, at }: { workerId: string | null; at: Date }) {
  if (workerId === null || workerId === '') return
  if (workerId === BUILTIN_LOCK) {
    /* WHY: The built-in row is already locked, including during recovery. */
    const previous = await tx.mediaRuntime.findUniqueOrThrow({ where: { id: BUILTIN_LOCK } })
    const next = cooldownState({ until: previous.cooldownUntil, failures: previous.failures }, at)
    if (!previous.cooldownUntil || next.until > previous.cooldownUntil) {
      await tx.mediaRuntime.update({ where: { id: BUILTIN_LOCK }, data: { cooldownUntil: next.until, failures: next.failures } })
    }
    return
  }
  const worker = await tx.registeredWorker.findUnique({ where: { id: workerId }, select: { mediaCooldownUntil: true, mediaFailures: true } })
  if (!worker) return
  const next = cooldownState({ until: worker.mediaCooldownUntil, failures: worker.mediaFailures }, at)
  /* WHY: Old expirations discovered later must never shorten an existing cooldown. */
  if (!worker.mediaCooldownUntil || next.until > worker.mediaCooldownUntil) {
    await tx.registeredWorker.update({ where: { id: workerId }, data: { mediaCooldownUntil: next.until, mediaFailures: next.failures } })
  }
}

function retryData(job: MediaJob, { at, code }: { at: Date; code: string }) {
  const retry = job.attempt < MAX_ATTEMPTS
  return {
    status: retry ? 'queued' : 'failed', availableAt: retry ? addMs(at, retryDelay(job.attempt)) : at,
    workerId: null, leaseHash: null, leaseExpiresAt: null, errorCode: code,
  }
}

let recoveryCursor: RecoveryCursor | null = null

async function lockExpiredWorker(tx: Tx, workerId: string | null): Promise<boolean> {
  /* WHY: Lock worker before job, but an absent worker must not strand an expired lease. */
  if (workerId === BUILTIN_LOCK) {
    const locked = await tx.$queryRaw<Id[]>`SELECT id FROM media_runtime WHERE id = ${BUILTIN_LOCK} FOR UPDATE SKIP LOCKED`
    if (locked.length !== 0) return true
    if (await tx.mediaRuntime.findUnique({ where: { id: BUILTIN_LOCK } }) !== null) return false
    await builtinLock(tx)
    return true
  }
  if (workerId === null || workerId === '') return true
  const locked = await tx.$queryRaw<Id[]>`SELECT id FROM workers WHERE id = ${workerId} FOR UPDATE SKIP LOCKED`
  return locked.length !== 0 || await tx.registeredWorker.findUnique({ where: { id: workerId }, select: { id: true } }) === null
}

export async function recoverExpired() {
  const now = await databaseTime(prisma)
  const page = (after: RecoveryCursor | null) => prisma.mediaJob.findMany({
    where: { status: 'leased', leaseExpiresAt: { lte: now }, ...(after ? { OR: [
      { leaseExpiresAt: { gt: after.leaseExpiresAt } }, { leaseExpiresAt: after.leaseExpiresAt, id: { gt: after.id } },
    ] } : {}) },
    select: { id: true, workerId: true, leaseExpiresAt: true }, orderBy: [{ leaseExpiresAt: 'asc' }, { id: 'asc' }], take: RECOVERY_BATCH,
  })
  let expired = await page(recoveryCursor)
  if (!expired.length && recoveryCursor) expired = await page(null)
  const last = expired.at(-1)
  recoveryCursor = expired.length === RECOVERY_BATCH && last !== undefined && last.leaseExpiresAt !== null
    ? { id: last.id, leaseExpiresAt: last.leaseExpiresAt } : null
  for (const candidate of expired) {
    await workerTransaction(async tx => {
      if (!await lockExpiredWorker(tx, candidate.workerId)) return
      const locked = await tx.$queryRaw<Id[]>`SELECT id FROM media_jobs WHERE id = ${candidate.id} FOR UPDATE SKIP LOCKED`
      if (locked.length === 0) return
      const job = await tx.mediaJob.findUnique({ where: { id: candidate.id } })
      const time = await databaseTime(tx)
      if (!job || job.workerId !== candidate.workerId || job.status !== 'leased' || !job.leaseExpiresAt || job.leaseExpiresAt > time) return
      await tx.mediaJob.update({ where: { id: job.id }, data: retryData(job, { at: job.leaseExpiresAt, code: 'LEASE_EXPIRED' }) })
      await coolWorker(tx, { workerId: job.workerId, at: job.leaseExpiresAt })
    })
  }
}

export async function grantLease(tx: Tx, { worker, job }: { worker: WorkerIdentity; job: JobWithFile & { task: MediaTask } }): Promise<MediaClaim> {
  await assertWorker(tx, { worker, task: job.task })
  const lease = randomBytes(LEASE_TOKEN_BYTES).toString('base64url')
  const startedAt = await databaseTime(tx)
  const expiresAt = addMs(startedAt, leaseMs(job.task))
  await tx.mediaJob.update({ where: { id: job.id }, data: {
    status: 'leased', attempt: { increment: 1 }, workerId: worker.id,
    startedAt, completedAt: null, progressPercent: null, etaAt: null,
    leaseHash: leaseDigest(lease), leaseExpiresAt: expiresAt, errorCode: null,
  } })
  return { id: job.id, task: job.task, lease, expiresAt: expiresAt.toISOString(), mimeType: job.file.mimeType,
    sizeBytes: job.file.sizeBytes.toString(), profileVersion: job.profileVersion }
}

function matchesLeaseHash(stored: string | null, lease: string): boolean {
  if (stored === null) return false
  const expected = Buffer.from(stored)
  const supplied = Buffer.from(leaseDigest(lease))
  return expected.length === supplied.length && timingSafeEqual(expected, supplied)
}

export function isCurrentJobSource(job: JobWithFile): boolean {
  return job.file.userId === job.userId && job.file.status === 'active' && job.file.deletedAt === null &&
    taskFor(job.file.mimeType) === job.task && sourceVersion(job.file) === job.sourceVersion
}

function hasLeaseIdentity(job: JobWithFile | null, { workerId, before }: { workerId: string; before: Pick<MediaJob, 'userId' | 'fileId'> }): job is JobWithFile & { task: MediaTask } {
  return !!job && isMediaTask(job.task) && job.status === 'leased' && job.workerId === workerId &&
    job.userId === before.userId && job.fileId === before.fileId
}

function hasCurrentLease(job: JobWithFile, { lease, now }: { lease: string; now: Date }): boolean {
  return matchesLeaseHash(job.leaseHash, lease) && job.leaseExpiresAt !== null && !(job.leaseExpiresAt <= now) &&
    job.profileVersion === profileVersion && isCurrentJobSource(job)
}

export async function checkLease(tx: Tx, access: LeaseAccess): Promise<JobWithFile> {
  return await validateLease(tx, access)
}

async function validateLease(tx: Tx, { worker, id, lease }: LeaseAccess): Promise<JobWithFile> {
  if (typeof lease !== 'string' || lease.length === 0 || lease.length > MAX_LEASE_TOKEN_LENGTH) throw stale()
  await lockWorker(tx, worker)
  const before = await tx.mediaJob.findUnique({ where: { id }, select: { fileId: true, userId: true } })
  if (!before || (!isBuiltin(worker) && before.userId !== worker.userId)) throw stale()
  const files = await tx.$queryRaw<Id[]>`
    SELECT id FROM files WHERE id = ${before.fileId} AND user_id = ${before.userId} FOR SHARE
  `
  if (files.length === 0) throw stale()
  await tx.$queryRaw`SELECT id FROM media_jobs WHERE id = ${id} FOR UPDATE`
  const job = await tx.mediaJob.findUnique({ where: { id }, include: { file: true } })
  const now = await databaseTime(tx)
  if (!hasLeaseIdentity(job, { workerId: worker.id, before }) || !hasCurrentLease(job, { lease, now })) throw stale()
  await assertWorker(tx, { worker, task: job.task })
  return job
}

export async function renew({ worker, id, lease, progress }: LeaseAccess & { progress?: { progressPercent: number | null; etaAt: Date | null } }): Promise<Date> {
  return await workerTransaction(async tx => {
    const job = await validateLease(tx, { worker, id, lease })
    const now = await databaseTime(tx)
    if (!job.leaseExpiresAt || job.leaseExpiresAt <= now || !isMediaTask(job.task)) throw stale()
    const expiresAt = addMs(now, leaseMs(job.task))
    await tx.mediaJob.update({ where: { id }, data: { leaseExpiresAt: expiresAt, ...progress } })
    return expiresAt
  })
}

export async function fail({ worker, id, lease, code }: LeaseAccess & { code: string }): Promise<void> {
  if (!/^[A-Z][A-Z0-9_]{0,47}$/.test(code)) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid failure code.')
  await workerTransaction(async tx => {
    const job = await validateLease(tx, { worker, id, lease })
    const now = await databaseTime(tx)
    if (!job.leaseExpiresAt || job.leaseExpiresAt <= now) throw stale()
    await tx.mediaJob.update({ where: { id }, data: retryData(job, { at: now, code }) })
    await coolWorker(tx, { workerId: worker.id, at: now })
  })
}

/* WHY: Publication resets failures in the same transaction as lease validation and completion. */
export async function resetFailures(tx: Tx, worker: WorkerIdentity): Promise<void> {
  await lockWorker(tx, worker)
  if (isBuiltin(worker)) {
    await tx.mediaRuntime.update({ where: { id: BUILTIN_LOCK }, data: { cooldownUntil: null, failures: 0 } })
  } else {
    await tx.registeredWorker.update({ where: { id: worker.id }, data: { mediaCooldownUntil: null, mediaFailures: 0 } })
  }
}
