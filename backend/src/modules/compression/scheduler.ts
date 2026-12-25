import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { CompressionJob, File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { tokenHash, workerTransaction } from '../workers/runtime.js'
import { sourceVersion } from '../media/version.js'
import {
  builtinStatus,
  denied,
  isBuiltinWorker,
  parseStoredTasks,
  WORKER_ONLINE_MS,
  type Worker,
} from './auth.js'
import { compressionTaskFor } from './queue.js'
import type { Source } from './provider.js'

export const LEASE_MS = 120_000
const MAX_ATTEMPTS = 3
const PAGE_SIZE = 64
const CURSOR_TTL = 2 * 60_000
const ACTIVE_STATUSES = ['leased', 'validating']

export type ClaimedJob = {
  id: string
  task: string
  mimeType: string
  sizeBytes: string
  leaseToken: string
}

type LeaseJob = CompressionJob & { file: Source }
type Cursor = { createdAt: Date; id: string }
type JobWithFile = CompressionJob & { file: File }

function stale(): HttpError {
  return new HttpError(409, 'LEASE_STALE', 'Lease is no longer valid.')
}

function freshHeartbeat(timestamp: Date | null | undefined, now: Date): boolean {
  return timestamp !== null && timestamp !== undefined && now.getTime() - timestamp.getTime() < WORKER_ONLINE_MS
}

function claimableFile(job: CompressionJob, file: File, effective: string[], builtin: boolean, userId: string | null, now: Date): boolean {
  if (job.status !== 'queued' || job.attempt >= MAX_ATTEMPTS || job.availableAt > now) return false
  if (!effective.includes(job.task)) return false
  if (!builtin && (userId === null || job.userId !== userId)) return false
  if (file.userId !== job.userId) return false
  if (file.provider === 'google_drive' && process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES !== 'true') return false
  if (file.status !== 'active' || file.deletedAt !== null) return false
  if (file.compressedVersion !== null && file.compressedVersion === job.sourceVersion) return false
  if (sourceVersion(file) !== job.sourceVersion) return false
  if (compressionTaskFor(file.mimeType) !== job.task) return false
  if (job.originalBytes !== file.sizeBytes) return false
  if (job.mimeType.toLowerCase() !== file.mimeType.toLowerCase()) return false
  return true
}

// Built-in processing yields while an online, healthy external worker for the
// same owner and task still has its one slot free. If the external worker is
// busy or unavailable, the built-in remains a bounded fallback instead of
// leaving the queue idle.
async function externalCanTake(
  tx: Prisma.TransactionClient,
  userId: string,
  task: string,
  now: Date,
): Promise<boolean> {
  const workers = await tx.registeredWorker.findMany({
    where: {
      userId,
      status: 'active',
      managedKey: null,
      compressionHeartbeatAt: { gt: new Date(now.getTime() - WORKER_ONLINE_MS) },
      OR: [
        { compressionCooldownUntil: null },
        { compressionCooldownUntil: { lte: now } },
      ],
      user: { status: 'active', role: 'admin' },
    },
    select: { id: true, compressionGrants: true, compressionTasks: true },
  })
  for (const row of workers) {
    const grants = parseStoredTasks(row.compressionGrants)
    if (!grants.includes(task)) continue
    const advertised = parseStoredTasks(row.compressionTasks)
    if (!advertised.includes(task)) continue
    const active = await tx.compressionJob.count({
      where: {
        workerId: row.id,
        status: { in: ACTIVE_STATUSES },
        leaseExpiresAt: { gt: now },
      },
    })
    if (active < 1) return true
  }
  return false
}

const cursors = new Map<string, { after: Cursor; seenAt: number }>()

export async function claim(worker: Worker): Promise<ClaimedJob | null> {
  if (!worker || typeof worker.id !== 'string' || !worker.id || worker.id.length > 48) denied()
  if (worker.userId !== null && typeof worker.userId !== 'string') denied()
  const builtin = isBuiltinWorker(worker)
  if (worker.id === 'builtin' && !builtin) denied()
  if (!builtin && (!worker.userId || worker.id === 'builtin')) denied()

  let nextCursor: Cursor | null | undefined
  const result = await workerTransaction(async tx => {
    nextCursor = undefined
    const startedAt = new Date()
    let effective: string[]

    if (builtin) {
      // Serialize the single built-in slot across API replicas and cursors.
      await tx.$executeRaw`INSERT INTO media_runtime (id, failures) VALUES ('compression', 0)
        ON DUPLICATE KEY UPDATE id = id`
      const state = builtinStatus()
      if (!state.online) return null
      effective = parseStoredTasks(state.tasks)
      if (effective.length === 0) return null
      const active = await tx.compressionJob.count({
        where: {
          workerId: 'builtin',
          status: { in: ACTIVE_STATUSES },
          leaseExpiresAt: { gt: startedAt },
        },
      })
      if (active >= 1) return null
    } else {
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM workers WHERE id = ${worker.id} AND user_id = ${worker.userId} FOR UPDATE
      `
      if (!locked) denied()
      const row = await tx.registeredWorker.findFirst({
        where: {
          id: worker.id,
          userId: worker.userId!,
          status: 'active',
          managedKey: null,
          user: { status: 'active', role: 'admin' },
        },
        select: {
          id: true,
          status: true,
          managedKey: true,
          credentialHash: true,
          compressionGrants: true,
          compressionTasks: true,
          compressionHeartbeatAt: true,
          compressionCooldownUntil: true,
          user: { select: { status: true, role: true } },
        },
      })
      if (!row || !row.credentialHash || row.status !== 'active' || row.managedKey !== null ||
          row.user?.status !== 'active' || row.user.role !== 'admin') denied()
      const grants = parseStoredTasks(row.compressionGrants)
      if (grants.length === 0) denied()
      const advertised = parseStoredTasks(row.compressionTasks)
      if (advertised.length === 0) return null
      const callerTasks = parseStoredTasks(worker.tasks)
      if (callerTasks.length === 0) return null
      effective = grants.filter(task => advertised.includes(task) && callerTasks.includes(task))
      if (effective.length === 0) return null
      if (!freshHeartbeat(row.compressionHeartbeatAt, startedAt)) return null
      if (row.compressionCooldownUntil && row.compressionCooldownUntil > startedAt) return null
      const active = await tx.compressionJob.count({
        where: {
          workerId: worker.id,
          status: { in: ACTIVE_STATUSES },
          leaseExpiresAt: { gt: startedAt },
        },
      })
      if (active >= 1) return null
    }

    const saved = cursors.get(worker.id)
    let after = saved && Date.now() - saved.seenAt < CURSOR_TTL ? saved.after : undefined
    const pageFor = (cursor: Cursor | undefined) => tx.compressionJob.findMany({
      where: {
        status: 'queued',
        attempt: { lt: MAX_ATTEMPTS },
        availableAt: { lte: startedAt },
        task: { in: effective },
        ...(builtin ? {} : { userId: worker.userId! }),
        file: { status: 'active', deletedAt: null, user: { status: 'active' } },
        ...(cursor ? {
          OR: [
            { createdAt: { gt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { gt: cursor.id } },
          ],
        } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PAGE_SIZE,
      include: { file: true },
    })

    let page: JobWithFile[] = await pageFor(after)
    if (page.length === 0 && after) {
      after = undefined
      page = await pageFor(undefined)
    }
    if (page.length === 0) {
      nextCursor = null
      return null
    }

    for (const candidate of page) {
      if (!claimableFile(candidate, candidate.file, effective, builtin, worker.userId, startedAt)) continue
      if (builtin && await externalCanTake(tx, candidate.userId, candidate.task, startedAt)) continue

      // External workers lock the worker row, so their own claims are already
      // serialized. Built-in has no registry row; waiting on the candidate
      // without SKIP LOCKED serializes concurrent built-in claims on the same
      // candidate before the capacity recheck below.
      const [locked] = builtin
        ? await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM compression_jobs WHERE id = ${candidate.id} AND status = 'queued' FOR UPDATE
          `
        : await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM compression_jobs WHERE id = ${candidate.id} AND status = 'queued' FOR UPDATE SKIP LOCKED
          `
      if (!locked) continue

      const job = await tx.compressionJob.findUnique({
        where: { id: candidate.id },
        include: { file: true },
      })
      const now = new Date()
      if (!job) continue
      if (!claimableFile(job, job.file, effective, builtin, worker.userId, now)) continue

      if (builtin) {
        if (await externalCanTake(tx, job.userId, job.task, now)) continue
        const active = await tx.compressionJob.count({
          where: {
            workerId: 'builtin',
            status: { in: ACTIVE_STATUSES },
            leaseExpiresAt: { gt: now },
          },
        })
        if (active >= 1) return null
      }

      const leaseToken = randomBytes(32).toString('base64url')
      const claimedAt = new Date()
      await tx.compressionJob.update({
        where: { id: job.id },
        data: {
          status: 'leased',
          attempt: { increment: 1 },
          workerId: worker.id,
          leaseHash: tokenHash(leaseToken),
          leaseExpiresAt: new Date(claimedAt.getTime() + LEASE_MS),
          errorCode: null,
        },
      })
      nextCursor = null
      return {
        id: job.id,
        task: job.task,
        mimeType: job.mimeType,
        sizeBytes: job.originalBytes.toString(),
        leaseToken,
      }
    }

    nextCursor = page.length === PAGE_SIZE
      ? { createdAt: page[page.length - 1].createdAt, id: page[page.length - 1].id }
      : null
    return null
  })

  if (nextCursor === null) cursors.delete(worker.id)
  else if (nextCursor) {
    cursors.delete(worker.id)
    cursors.set(worker.id, { after: nextCursor, seenAt: Date.now() })
    if (cursors.size > 1024) cursors.delete(cursors.keys().next().value!)
  }
  return result
}

type LeaseDb = Prisma.TransactionClient | typeof prisma

async function readLease(db: LeaseDb, worker: Worker, id: string, lease: string, now: Date): Promise<LeaseJob> {
  if (typeof id !== 'string' || !id || typeof lease !== 'string' || !lease || lease.length > 512) throw stale()
  const builtin = isBuiltinWorker(worker)
  if (worker.id === 'builtin' && !builtin) denied()
  if (!builtin && !worker.userId) denied()

  const job = await db.compressionJob.findUnique({
    where: { id },
    include: { file: { include: { connectedAccount: true } } },
  })
  if (!job) throw stale()
  if (!builtin && job.userId !== worker.userId) throw stale()
  if (job.workerId !== worker.id) throw stale()
  if (job.status !== 'leased' && job.status !== 'validating') throw stale()

  const hash = tokenHash(lease)
  if (!job.leaseHash || job.leaseHash.length !== hash.length ||
      !timingSafeEqual(Buffer.from(job.leaseHash), Buffer.from(hash))) throw stale()
  if (!job.leaseExpiresAt || job.leaseExpiresAt <= now) throw stale()

  const file = job.file
  if (!file || file.userId !== job.userId || file.status !== 'active' || file.deletedAt !== null) throw stale()
  if (sourceVersion(file) !== job.sourceVersion) throw stale()
  if (compressionTaskFor(file.mimeType) !== job.task) throw stale()
  if (job.mimeType.toLowerCase() !== file.mimeType.toLowerCase()) throw stale()
  const account = file.connectedAccount
  if (!account || account.id !== file.connectedAccountId || account.userId !== job.userId ||
      account.status !== 'connected' || account.provider !== file.provider) throw stale()

  if (!builtin) {
    const row = await db.registeredWorker.findFirst({
      where: {
        id: worker.id,
        userId: worker.userId!,
        status: 'active',
        managedKey: null,
        user: { status: 'active', role: 'admin' },
      },
      select: {
        id: true,
        status: true,
        managedKey: true,
        credentialHash: true,
        compressionGrants: true,
        user: { select: { status: true, role: true } },
      },
    })
    if (!row || !row.credentialHash || row.status !== 'active' || row.managedKey !== null ||
        row.user?.status !== 'active' || row.user.role !== 'admin') denied()
    const grants = parseStoredTasks(row.compressionGrants)
    if (!grants.includes(job.task)) denied()
  }
  return job as LeaseJob
}

export async function checkLease(worker: Worker, id: string, lease: string): Promise<CompressionJob & { file: Source }> {
  return readLease(prisma, worker, id, lease, new Date())
}

export async function renew(worker: Worker, id: string, lease: string): Promise<void> {
  if (typeof lease !== 'string' || !lease || lease.length > 512) throw stale()
  const builtin = isBuiltinWorker(worker)
  if (worker.id === 'builtin' && !builtin) denied()
  if (!builtin && !worker.userId) denied()
  await workerTransaction(async tx => {
    if (!builtin) {
      // Lock the worker row first, matching pause/revoke/claim lock order.
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM workers WHERE id = ${worker.id} AND user_id = ${worker.userId} FOR UPDATE
      `
      if (!locked) denied()
    }
    const now = new Date()
    const job = await readLease(tx, worker, id, lease, now)
    const expiresAt = new Date(now.getTime() + LEASE_MS)
    const changed = await tx.compressionJob.updateMany({
      where: {
        id: job.id,
        workerId: worker.id,
        leaseHash: tokenHash(lease),
        status: job.status,
        leaseExpiresAt: { gt: now },
      },
      data: { leaseExpiresAt: expiresAt },
    })
    if (changed.count !== 1) throw stale()
  })
}
