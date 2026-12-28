import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Prisma, type CompressionJob, type File } from '@prisma/client'
import { mediaConfig } from '../../config/media.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion } from '../media/version.js'
import { tokenHash, workerTransaction } from '../workers/runtime.js'
import { builtinId, builtinStatus, denied, isBuiltinWorker, MAX_COMPRESSION_CONCURRENCY, parseStoredTasks, WORKER_ONLINE_MS, type Worker } from './auth.js'
import { allowsExecutor } from '../workers/executor-mode.js'
import { compressionTaskFor } from './queue.js'
import { higherPriority, workerProfile } from './worker-plan.js'
import { supportsCompression } from './capabilities.js'
import { compressionPriorityTime } from './priority.js'
import type { Source } from './provider.js'
import {
  type ResolvedRouting,
  type RoutingRule,
  builtinShouldYield,
  DEFAULT_ROUTING,
  defersToBuiltin,
  parseRouting,
  permitsWorker,
  resolveRouting,
} from './routing.js'

export const LEASE_MS = 120_000
const MAX_ATTEMPTS = 3
const PAGE_SIZE = 64
const CURSOR_TTL_MS = 120_000
const MAX_CURSORS = 1024
const MAX_WORKER_ID_LENGTH = 48
const MAX_LEASE_LENGTH = 512
const LEASE_TOKEN_BYTES = 32
const ACTIVE_STATUSES = ['leased', 'validating']
// WHY: Asynchronous validation frees the processing slot; only leases hold capacity.
const PROCESSING_STATUSES = ['leased']

export type ClaimedJob = { profileId?: string; id: string; task: string; mimeType: string; sizeBytes: string; leaseToken: string }
type LeaseJob = CompressionJob & { file: Source }
type Cursor = { createdAt: Date; id: string; priority: number }
type JobWithFile = CompressionJob & { file: File; priority: number }
type LeaseProof = { id: string; lease: string }
type LeaseDb = Prisma.TransactionClient | typeof prisma
type ClaimScope = {
  workerId: string
  ownerId: string | null
  tasks: string[]
  startedAt: Date
  capacity: number
  capabilities: unknown
  maxInputBytes?: bigint
  routes: Map<string, ResolvedRouting>
}
type ScanResult = { job: ClaimedJob | null; next: Cursor | null | undefined }
const cursors = new Map<string, { after: Cursor; seenAt: number }>()

function stale(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'LEASE_STALE', 'Lease is no longer valid.')
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isActiveOwner(user: { status: string } | null | undefined): boolean {
  return user?.status === 'active'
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

function acceptsJob(job: CompressionJob, { workerId, capabilities }: { workerId: string; capabilities: unknown }) {
  const profileId = workerProfile(job, workerId)
  return profileId !== null && supportsCompression(capabilities, { ...job, profileId })
}

function claimableFile(job: CompressionJob & { file: File | null | undefined }, scope: ClaimScope): boolean {
  const { file } = job
  return !!file && (scope.maxInputBytes === undefined || job.originalBytes <= scope.maxInputBytes) && isQueuedForScope(job, scope) && acceptsJob(job, scope) && matchesSource(job, file) &&
    (file.provider !== 'google_drive' || mediaConfig.driveConditionalWrites) &&
    file.compressedVersion !== job.sourceVersion && job.originalBytes === file.sizeBytes
}

function ruleForJob(scope: ClaimScope, job: CompressionJob): RoutingRule {
  const routes = scope.routes.get(job.userId) ?? DEFAULT_ROUTING
  return job.task === 'video.compress' ? routes['video.compress'] : routes['image.compress']
}

function isQueuedForScope(job: CompressionJob, scope: ClaimScope): boolean {
  const builtin = scope.ownerId === null
  return job.status === 'queued' && job.attempt < MAX_ATTEMPTS && job.availableAt <= scope.startedAt &&
    scope.tasks.includes(job.task) && (scope.ownerId === null || job.userId === scope.ownerId) &&
    permitsWorker(ruleForJob(scope, job), { id: scope.workerId, builtin })
}

async function hasCapacity(db: LeaseDb, { workerId, capacity, now }: {
  workerId: string; capacity: number; now: Date
}): Promise<boolean> {
  const limit = Number.isInteger(capacity) && capacity > 0 ? Math.min(capacity, MAX_COMPRESSION_CONCURRENCY) : 1
  const active = await db.compressionJob.count({
    where: { workerId, status: { in: PROCESSING_STATUSES }, leaseExpiresAt: { gt: now } },
  })
  return active < limit
}

// WHY: Yield the built-in slot only to an eligible external worker with spare capacity.
async function externalCanTake(tx: Prisma.TransactionClient, { job, now, ids }: {
  job: CompressionJob; now: Date; ids?: string[]
}): Promise<boolean> {
  if (!allowsExecutor(false)) return false
  const workers = await tx.registeredWorker.findMany({
    where: {
      ...(ids ? { id: { in: ids } } : {}),
      userId: job.userId, status: 'active', managedKey: null,
      compressionHeartbeatAt: { gt: new Date(now.getTime() - WORKER_ONLINE_MS) },
      OR: [{ compressionCooldownUntil: null }, { compressionCooldownUntil: { lte: now } }],
      user: { status: 'active' },
      credentialHash: { not: null },
    },
    select: { id: true, compressionGrants: true, compressionTasks: true, compressionConcurrency: true, compressionCapabilities: true },
  })
  for (const row of workers) {
    if (!parseStoredTasks(row.compressionGrants).includes(job.task) || !parseStoredTasks(row.compressionTasks).includes(job.task)) continue
    if (!acceptsJob(job, { workerId: row.id, capabilities: row.compressionCapabilities })) continue
    if (await hasCapacity(tx, { workerId: row.id, capacity: row.compressionConcurrency, now })) return true
  }
  return false
}

async function builtinCanTake(tx: Prisma.TransactionClient, { job, now }: {
  job: CompressionJob; now: Date
}): Promise<boolean> {
  const state = builtinStatus()
  const runtime = await tx.mediaRuntime.findUnique({ where: { id: 'compression' } })
  return state.online && !(runtime?.cooldownUntil && runtime.cooldownUntil > now) && state.tasks.includes(job.task) && acceptsJob(job, { workerId: builtinId, capabilities: state.capabilities }) &&
    await hasCapacity(tx, { workerId: builtinId, capacity: state.capacity, now })
}

async function routingForPage(tx: Prisma.TransactionClient, page: JobWithFile[]): Promise<Map<string, ResolvedRouting>> {
  const userIds = [...new Set(page.map(job => job.userId))]
  if (userIds.length === 0) return new Map<string, ResolvedRouting>()
  const rows = await tx.compressionPolicy.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, routing: true },
  })
  const stored = new Map(rows.map(row => [row.userId, row.routing]))
  return new Map(userIds.map(id => [id, resolveRouting(parseRouting(stored.get(id)))]))
}

async function lockWorker(tx: Prisma.TransactionClient, { workerId, ownerId }: { workerId: string; ownerId: string }) {
  const [locked] = await tx.$queryRaw<Array<{ id: string } | null | undefined>>`
    SELECT id FROM workers WHERE id = ${workerId} AND user_id = ${ownerId} FOR UPDATE
  `
  if (!locked) denied()
}

async function activeWorker(db: LeaseDb, { workerId, ownerId }: { workerId: string; ownerId: string }) {
  const row = await db.registeredWorker.findFirst({
    where: { id: workerId, userId: ownerId, status: 'active', managedKey: null, user: { status: 'active' } },
    select: {
      id: true, status: true, managedKey: true, credentialHash: true, compressionGrants: true,
      compressionTasks: true, compressionHeartbeatAt: true, compressionCooldownUntil: true,
      compressionConcurrency: true, compressionCapabilities: true, user: { select: { status: true } },
    },
  })
  if (!row || !isNonemptyString(row.credentialHash) || row.status !== 'active' || row.managedKey !== null || !isActiveOwner(row.user)) denied()
  return row
}

async function claimTasks(tx: Prisma.TransactionClient, { worker, ownerId, now }: {
  worker: Worker; ownerId: string | null; now: Date
}): Promise<{ tasks: string[]; capacity: number; capabilities?: unknown }> {
  if (ownerId === null) {
    // WHY: The built-in slot has no registry row; lock its runtime row so concurrent claims cannot exceed capacity.
    await tx.$executeRaw`INSERT INTO media_runtime (id, failures) VALUES ('compression', 0) ON DUPLICATE KEY UPDATE id = id`
    await tx.$queryRaw`SELECT id FROM media_runtime WHERE id = 'compression' FOR UPDATE`
    const state = builtinStatus()
    const runtime = await tx.mediaRuntime.findUniqueOrThrow({ where: { id: 'compression' } })
    return state.online && !(runtime.cooldownUntil && runtime.cooldownUntil > now)
      ? { tasks: parseStoredTasks(state.tasks), capacity: state.capacity, capabilities: state.capabilities }
      : { tasks: [], capacity: 0 }
  }
  const identity = { workerId: worker.id, ownerId }
  await lockWorker(tx, identity)
  const row = await activeWorker(tx, identity)
  const grants = parseStoredTasks(row.compressionGrants)
  if (grants.length === 0) denied()
  const heartbeat = row.compressionHeartbeatAt
  if (!freshHeartbeat(heartbeat, now)) return { tasks: [], capacity: 0 }
  if (row.compressionCooldownUntil !== null && row.compressionCooldownUntil > now) return { tasks: [], capacity: 0 }
  const advertised = parseStoredTasks(row.compressionTasks)
  const caller = parseStoredTasks(worker.tasks)
  return {
    tasks: grants.filter(task => advertised.includes(task) && caller.includes(task)),
    capacity: row.compressionConcurrency,
    capabilities: row.compressionCapabilities,
  }
}

function freshHeartbeat(heartbeat: Date | null | undefined, now: Date): boolean {
  return heartbeat != null && now.getTime() - heartbeat.getTime() < WORKER_ONLINE_MS
}

async function queuedPage(tx: Prisma.TransactionClient, { scope, after }: { scope: ClaimScope; after?: Cursor }): Promise<JobWithFile[]> {
  const { ownerId, tasks, startedAt } = scope
  // WHY: Each priority step is worth one minute; the ordering is stable as time passes.
  const rank = Prisma.sql`TIMESTAMPADD(SECOND, -j.priority * 60, j.createdAt)`
  const cursorRank = after ? compressionPriorityTime(after) : null
  const rows = await tx.$queryRaw<Array<{ id: string; priority: number }>>(Prisma.sql`
    SELECT j.id, j.priority FROM compression_jobs j
    JOIN files f ON f.id = j.fileId AND f.user_id = j.userId
    JOIN users u ON u.id = f.user_id
    WHERE j.status = 'queued' AND j.attempt < ${MAX_ATTEMPTS} AND j.availableAt <= ${startedAt}
      AND j.task IN (${Prisma.join(tasks)})
      ${ownerId === null ? Prisma.empty : Prisma.sql`AND j.userId = ${ownerId}`}
      AND f.status = 'active' AND f.deleted_at IS NULL AND u.status = 'active'
      ${after ? Prisma.sql`AND (${rank} > ${cursorRank} OR (${rank} = ${cursorRank} AND j.id > ${after.id}))` : Prisma.empty}
    ORDER BY ${rank} ASC, j.id ASC LIMIT ${PAGE_SIZE}
  `)
  if (!rows.length) return []
  const jobs = await tx.compressionJob.findMany({ where: { id: { in: rows.map(row => row.id) } }, include: { file: true } })
  const byId = new Map(jobs.map(job => [job.id, job]))
  return rows.flatMap(row => {
    const job = byId.get(row.id)
    return job ? [{ ...job, priority: row.priority }] : []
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
    startedAt: new Date(), processingFinishedAt: null, completedAt: null,
  } })
  const profileId = workerProfile(job, workerId)
  return { ...(profileId !== null && profileId !== 'default' ? { profileId } : {}), id: job.id, task: job.task, mimeType: job.mimeType, sizeBytes: job.originalBytes.toString(), leaseToken }
}

async function readQueuePage(tx: Prisma.TransactionClient, scope: ClaimScope) {
  const saved = cursors.get(scope.workerId)
  const after = saved && Date.now() - saved.seenAt < CURSOR_TTL_MS ? saved.after : undefined
  const page = await queuedPage(tx, { scope, after })
  return page.length === 0 && after ? await queuedPage(tx, { scope }) : page
}

function pageCursor(page: JobWithFile[]): Cursor | null {
  const last = page.at(-1)
  return page.length === PAGE_SIZE && last ? { id: last.id, createdAt: last.createdAt, priority: last.priority } : null
}

async function scanQueue(tx: Prisma.TransactionClient, scope: ClaimScope): Promise<ScanResult> {
  const page = await readQueuePage(tx, scope)
  const routes = await routingForPage(tx, page)
  const scoped: ClaimScope = { ...scope, routes }
  const builtin = scope.ownerId === null
  for (const candidate of page) {
    if (!claimableFile(candidate, scoped)) continue
    if (await yieldsToPreferred(tx, { scope: scoped, job: candidate })) continue
    const job = await lockCandidate(tx, { id: candidate.id, builtin })
    const now = new Date()
    if (!job || !claimableFile(job, { ...scoped, startedAt: now })) continue
    const current: ClaimScope = { ...scoped, startedAt: now }
    if (await yieldsToPreferred(tx, { scope: current, job })) continue
    if (builtin && !await hasCapacity(tx, { workerId: scope.workerId, capacity: scope.capacity, now })) return { job: null, next: undefined }
    return { job: await saveClaim(tx, { job, workerId: scope.workerId }), next: null }
  }
  return { job: null, next: pageCursor(page) }
}

async function yieldsToPreferred(tx: Prisma.TransactionClient, { scope, job }: { scope: ClaimScope; job: CompressionJob }) {
  const rule = ruleForJob(scope, job)
  const now = scope.startedAt
  if (scope.ownerId !== null) {
    if (defersToBuiltin(rule) && await builtinCanTake(tx, { job, now })) return true
    const ids = higherPriority(job, scope.workerId).filter(id => permitsWorker(rule, { id, builtin: false }))
    return ids.length > 0 && await externalCanTake(tx, { job, now, ids })
  }
  return builtinShouldYield(rule) && await externalCanTake(tx, { job, now })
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

export async function claim(worker: Worker | null | undefined, maxInputBytes?: bigint): Promise<ClaimedJob | null> {
  if (!worker || !isNonemptyString(worker.id) || worker.id.length > MAX_WORKER_ID_LENGTH) denied()
  if (!allowsExecutor(isBuiltinWorker(worker))) denied()
  if (worker.userId !== null && typeof worker.userId !== 'string') denied()
  const ownerId = ownerScope(worker)
  const result = await workerTransaction(async tx => {
    const startedAt = new Date()
    const limits = await claimTasks(tx, { worker, ownerId, now: startedAt })
    if (limits.tasks.length === 0 ||
      !await hasCapacity(tx, { workerId: worker.id, capacity: limits.capacity, now: startedAt })) return null
    return await scanQueue(tx, {
      workerId: worker.id, ownerId, tasks: limits.tasks, startedAt,
      capacity: limits.capacity, capabilities: limits.capabilities, routes: new Map<string, ResolvedRouting>(), maxInputBytes,
    })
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
  if (!allowsExecutor(workerId === builtinId && ownerId === null)) throw stale()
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

export async function renew(worker: Worker, proof: LeaseProof & { progress?: { progressPercent: number | null; etaAt: Date | null } }): Promise<void> {
  if (!validToken(proof.lease)) throw stale()
  const ownerId = ownerScope(worker)
  await workerTransaction(async tx => {
    // WHY: Renew follows the same worker-first lock order as claim and revocation.
    if (ownerId !== null) await lockWorker(tx, { workerId: worker.id, ownerId })
    const now = new Date()
    const job = await readLease(tx, { workerId: worker.id, ownerId, proof, now })
    const changed = await tx.compressionJob.updateMany({
      where: { id: job.id, workerId: worker.id, leaseHash: tokenHash(proof.lease), status: job.status, leaseExpiresAt: { gt: now } },
      data: { leaseExpiresAt: new Date(now.getTime() + LEASE_MS), ...proof.progress },
    })
    if (changed.count !== 1) throw stale()
  })
}
