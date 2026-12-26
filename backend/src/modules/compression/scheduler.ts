import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { CompressionJob, File, Prisma } from '@prisma/client'
import { mediaConfig } from '../../config/media.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion } from '../media/version.js'
import { tokenHash, workerTransaction } from '../workers/runtime.js'
import { builtinStatus, denied, isBuiltinWorker, parseStoredTasks, WORKER_ONLINE_MS, type Worker } from './auth.js'
import { compressionTaskFor } from './queue.js'
import type { Source } from './provider.js'

export const LEASE_MS = 120_000
const MAX_ATTEMPTS = 3
const PAGE_SIZE = 64
const CURSOR_TTL_MS = 120_000
const MAX_CURSORS = 1024
const MAX_WORKER_ID_LENGTH = 48
const MAX_LEASE_LENGTH = 512
const LEASE_TOKEN_BYTES = 32
const ACTIVE_STATUSES = ['leased', 'validating']

export type ClaimedJob = { id: string; task: string; mimeType: string; sizeBytes: string; leaseToken: string }
type LeaseJob = CompressionJob & { file: Source }
type Cursor = { createdAt: Date; id: string }
type JobWithFile = CompressionJob & { file: File }
type LeaseProof = { id: string; lease: string }
type LeaseDb = Prisma.TransactionClient | typeof prisma
type ClaimScope = { workerId: string; ownerId: string | null; tasks: string[]; startedAt: Date }
type ScanResult = { job: ClaimedJob | null; next: Cursor | null | undefined }
const cursors = new Map<string, { after: Cursor; seenAt: number }>()

function stale(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'LEASE_STALE', 'Lease is no longer valid.')
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isActiveAdmin(user: { role: string; status: string } | null | undefined): boolean {
  return user?.status === 'active' && user.role === 'admin'
}

function ownerScope(worker: Worker): string | null {
  if (isBuiltinWorker(worker)) return null
  if (worker.id === 'builtin' || !isNonemptyString(worker.userId)) denied()
  return worker.userId
}

function matchesSource(job: CompressionJob, file: File): boolean {
  return file.userId === job.userId && file.status === 'active' && file.deletedAt === null &&
    sourceVersion(file) === job.sourceVersion && compressionTaskFor(file.mimeType) === job.task &&
    job.mimeType.toLowerCase() === file.mimeType.toLowerCase()
}

function claimableFile(job: CompressionJob & { file: File | null | undefined }, scope: ClaimScope): boolean {
  const { file } = job
  return !!file && isQueuedForScope(job, scope) && matchesSource(job, file) &&
    (file.provider !== 'google_drive' || mediaConfig.driveConditionalWrites) &&
    file.compressedVersion !== job.sourceVersion && job.originalBytes === file.sizeBytes
}

function isQueuedForScope(job: CompressionJob, scope: ClaimScope): boolean {
  return job.status === 'queued' && job.attempt < MAX_ATTEMPTS && job.availableAt <= scope.startedAt &&
    scope.tasks.includes(job.task) && (scope.ownerId === null || job.userId === scope.ownerId)
}

async function hasFreeSlot(db: LeaseDb, { workerId, now }: { workerId: string; now: Date }): Promise<boolean> {
  return await db.compressionJob.count({ where: { workerId, status: { in: ACTIVE_STATUSES }, leaseExpiresAt: { gt: now } } }) === 0
}

// WHY: Yield the built-in slot only to an eligible external worker with spare capacity.
async function externalCanTake(tx: Prisma.TransactionClient, { job, now }: { job: CompressionJob; now: Date }): Promise<boolean> {
  const workers = await tx.registeredWorker.findMany({
    where: {
      userId: job.userId, status: 'active', managedKey: null,
      compressionHeartbeatAt: { gt: new Date(now.getTime() - WORKER_ONLINE_MS) },
      OR: [{ compressionCooldownUntil: null }, { compressionCooldownUntil: { lte: now } }],
      user: { status: 'active', role: 'admin' },
    },
    select: { id: true, compressionGrants: true, compressionTasks: true },
  })
  for (const row of workers) {
    if (!parseStoredTasks(row.compressionGrants).includes(job.task) || !parseStoredTasks(row.compressionTasks).includes(job.task)) continue
    if (await hasFreeSlot(tx, { workerId: row.id, now })) return true
  }
  return false
}

async function lockWorker(tx: Prisma.TransactionClient, { workerId, ownerId }: { workerId: string; ownerId: string }) {
  const [locked] = await tx.$queryRaw<Array<{ id: string } | null | undefined>>`
    SELECT id FROM workers WHERE id = ${workerId} AND user_id = ${ownerId} FOR UPDATE
  `
  if (!locked) denied()
}

async function activeWorker(db: LeaseDb, { workerId, ownerId }: { workerId: string; ownerId: string }) {
  const row = await db.registeredWorker.findFirst({
    where: { id: workerId, userId: ownerId, status: 'active', managedKey: null, user: { status: 'active', role: 'admin' } },
    select: {
      id: true, status: true, managedKey: true, credentialHash: true, compressionGrants: true,
      compressionTasks: true, compressionHeartbeatAt: true, compressionCooldownUntil: true,
      user: { select: { status: true, role: true } },
    },
  })
  if (!row || !isNonemptyString(row.credentialHash) || row.status !== 'active' || row.managedKey !== null || !isActiveAdmin(row.user)) denied()
  return row
}

async function claimTasks(tx: Prisma.TransactionClient, { worker, ownerId, now }: { worker: Worker; ownerId: string | null; now: Date }) {
  if (ownerId === null) {
    // WHY: The built-in slot has no registry row to lock across replicas.
    await tx.$executeRaw`INSERT INTO media_runtime (id, failures) VALUES ('compression', 0) ON DUPLICATE KEY UPDATE id = id`
    const state = builtinStatus()
    return state.online ? parseStoredTasks(state.tasks) : []
  }
  const identity = { workerId: worker.id, ownerId }
  await lockWorker(tx, identity)
  const row = await activeWorker(tx, identity)
  const grants = parseStoredTasks(row.compressionGrants)
  if (grants.length === 0) denied()
  const heartbeat = row.compressionHeartbeatAt
  if (!freshHeartbeat(heartbeat, now)) return []
  if (row.compressionCooldownUntil !== null && row.compressionCooldownUntil > now) return []
  const advertised = parseStoredTasks(row.compressionTasks)
  const caller = parseStoredTasks(worker.tasks)
  return grants.filter(task => advertised.includes(task) && caller.includes(task))
}

function freshHeartbeat(heartbeat: Date | null | undefined, now: Date): boolean {
  return heartbeat != null && now.getTime() - heartbeat.getTime() < WORKER_ONLINE_MS
}

function queuedPage(tx: Prisma.TransactionClient, { scope, after }: { scope: ClaimScope; after?: Cursor }) {
  const { ownerId, tasks, startedAt } = scope
  return tx.compressionJob.findMany({
    where: {
      status: 'queued', attempt: { lt: MAX_ATTEMPTS }, availableAt: { lte: startedAt }, task: { in: tasks },
      ...(ownerId === null ? {} : { userId: ownerId }),
      file: { status: 'active', deletedAt: null, user: { status: 'active' } },
      ...(after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: PAGE_SIZE, include: { file: true },
  })
}

async function lockCandidate(tx: Prisma.TransactionClient, { id, builtin }: { id: string; builtin: boolean }) {
  // WHY: Built-in claims wait before rechecking capacity; external workers can skip locked candidates.
  const [locked] = builtin
    ? await tx.$queryRaw<Array<{ id: string } | null | undefined>>`SELECT id FROM compression_jobs WHERE id = ${id} AND status = 'queued' FOR UPDATE`
    : await tx.$queryRaw<Array<{ id: string } | null | undefined>>`SELECT id FROM compression_jobs WHERE id = ${id} AND status = 'queued' FOR UPDATE SKIP LOCKED`
  return locked ? await tx.compressionJob.findUnique({ where: { id }, include: { file: true } }) : null
}

async function saveClaim(tx: Prisma.TransactionClient, { job, workerId }: { job: CompressionJob; workerId: string }): Promise<ClaimedJob> {
  const leaseToken = randomBytes(LEASE_TOKEN_BYTES).toString('base64url')
  await tx.compressionJob.update({ where: { id: job.id }, data: {
    status: 'leased', attempt: { increment: 1 }, workerId, leaseHash: tokenHash(leaseToken),
    leaseExpiresAt: new Date(Date.now() + LEASE_MS), errorCode: null,
  } })
  return { id: job.id, task: job.task, mimeType: job.mimeType, sizeBytes: job.originalBytes.toString(), leaseToken }
}

async function readQueuePage(tx: Prisma.TransactionClient, scope: ClaimScope) {
  const saved = cursors.get(scope.workerId)
  const after = saved && Date.now() - saved.seenAt < CURSOR_TTL_MS ? saved.after : undefined
  const page = await queuedPage(tx, { scope, after })
  return page.length === 0 && after ? await queuedPage(tx, { scope }) : page
}

function pageCursor(page: JobWithFile[]): Cursor | null {
  const last = page.at(-1)
  return page.length === PAGE_SIZE && last ? { id: last.id, createdAt: last.createdAt } : null
}

async function scanQueue(tx: Prisma.TransactionClient, scope: ClaimScope): Promise<ScanResult> {
  const page = await readQueuePage(tx, scope)
  const builtin = scope.ownerId === null
  for (const candidate of page) {
    if (!claimableFile(candidate, scope)) continue
    if (await yieldsToExternal(tx, { scope, job: candidate })) continue
    const job = await lockCandidate(tx, { id: candidate.id, builtin })
    const now = new Date()
    if (!job || !claimableFile(job, { ...scope, startedAt: now })) continue
    if (await yieldsToExternal(tx, { scope: { ...scope, startedAt: now }, job })) continue
    if (builtin && !await hasFreeSlot(tx, { workerId: scope.workerId, now })) return { job: null, next: undefined }
    return { job: await saveClaim(tx, { job, workerId: scope.workerId }), next: null }
  }
  return { job: null, next: pageCursor(page) }
}

function yieldsToExternal(tx: Prisma.TransactionClient, { scope, job }: { scope: ClaimScope; job: CompressionJob }) {
  return scope.ownerId === null && externalCanTake(tx, { job, now: scope.startedAt })
}

function updateCursor(workerId: string, next: ScanResult['next']) {
  if (next === undefined) return
  cursors.delete(workerId)
  if (!next) return
  cursors.set(workerId, { after: next, seenAt: Date.now() })
  if (cursors.size <= MAX_CURSORS) return
  const oldest = cursors.keys().next()
  if (!oldest.done) cursors.delete(oldest.value)
}

export async function claim(worker: Worker | null | undefined): Promise<ClaimedJob | null> {
  if (!worker || !isNonemptyString(worker.id) || worker.id.length > MAX_WORKER_ID_LENGTH) denied()
  if (worker.userId !== null && typeof worker.userId !== 'string') denied()
  const ownerId = ownerScope(worker)
  const result = await workerTransaction(async tx => {
    const startedAt = new Date()
    const tasks = await claimTasks(tx, { worker, ownerId, now: startedAt })
    if (tasks.length === 0 || !await hasFreeSlot(tx, { workerId: worker.id, now: startedAt })) return null
    return await scanQueue(tx, { workerId: worker.id, ownerId, tasks, startedAt })
  })
  if (!result) return null
  updateCursor(worker.id, result.next)
  return result.job
}

function validToken(lease: unknown): lease is string {
  return isNonemptyString(lease) && lease.length <= MAX_LEASE_LENGTH
}

function verifyLease(job: LeaseJob, { workerId, lease, now }: { workerId: string; lease: string; now: Date }) {
  if (job.workerId !== workerId || !ACTIVE_STATUSES.includes(job.status)) throw stale()
  const hash = tokenHash(lease)
  if (!isNonemptyString(job.leaseHash) || job.leaseHash.length !== hash.length) throw stale()
  const stored = Buffer.from(job.leaseHash)
  const expected = Buffer.from(hash)
  if (stored.length !== expected.length || !timingSafeEqual(stored, expected)) throw stale()
  if (!(job.leaseExpiresAt instanceof Date && job.leaseExpiresAt > now)) throw stale()
}

function verifySource(job: CompressionJob & { file: (File & { connectedAccount: Source['connectedAccount'] | null }) | null }) {
  const { file } = job
  if (!file || !matchesSource(job, file)) throw stale()
  const account = file.connectedAccount
  if (!account || account.id !== file.connectedAccountId || account.userId !== job.userId ||
    account.status !== 'connected' || account.provider !== file.provider) throw stale()
}

async function readLease(db: LeaseDb, { workerId, ownerId, proof, now }: {
  workerId: string; ownerId: string | null; proof: LeaseProof; now: Date
}): Promise<LeaseJob> {
  if (!isNonemptyString(proof.id) || !validToken(proof.lease)) throw stale()
  const job = await db.compressionJob.findUnique({ where: { id: proof.id }, include: { file: { include: { connectedAccount: true } } } })
  if (!job || (ownerId !== null && job.userId !== ownerId)) throw stale()
  verifyLease(job, { workerId, lease: proof.lease, now })
  verifySource(job)
  if (ownerId !== null) {
    const row = await activeWorker(db, { workerId, ownerId })
    if (!parseStoredTasks(row.compressionGrants).includes(job.task)) denied()
  }
  return job
}

export async function checkLease(worker: Worker, proof: LeaseProof): Promise<LeaseJob> {
  if (!isNonemptyString(proof.id) || !validToken(proof.lease)) throw stale()
  return await readLease(prisma, { workerId: worker.id, ownerId: ownerScope(worker), proof, now: new Date() })
}

export async function renew(worker: Worker, proof: LeaseProof): Promise<void> {
  if (!validToken(proof.lease)) throw stale()
  const ownerId = ownerScope(worker)
  await workerTransaction(async tx => {
    // WHY: Renew follows the same worker-first lock order as claim and revocation.
    if (ownerId !== null) await lockWorker(tx, { workerId: worker.id, ownerId })
    const now = new Date()
    const job = await readLease(tx, { workerId: worker.id, ownerId, proof, now })
    const changed = await tx.compressionJob.updateMany({
      where: { id: job.id, workerId: worker.id, leaseHash: tokenHash(proof.lease), status: job.status, leaseExpiresAt: { gt: now } },
      data: { leaseExpiresAt: new Date(now.getTime() + LEASE_MS) },
    })
    if (changed.count !== 1) throw stale()
  })
}
