import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { mediaGrants } from '../media/types.js'
import { online, workerTransaction } from '../workers/runtime.js'
import { clearedAttempt, clearedLease, wakeQueue } from './admin-job-write.js'
import { enrollmentGrantsSchema, isApprovedGrant } from './enrollment.js'
import { managedLocalGrant } from './routing.js'
import type { Grant } from './tasks.js'
import { issueToken, tokenHash } from './worker-auth.js'

const MAX_ATTEMPTS = 3
const ENROLLMENT_MS = 900_000
export const WORKER_ONLINE_MS = 120_000

const workerSelect = {
  id: true,
  name: true,
  status: true,
  grants: true,
  compressionGrants: true,
  managedKey: true,
  lastSeenAt: true,
  createdAt: true,
  maxConcurrency: true,
  enrollmentExpiresAt: true,
} satisfies Prisma.RegisteredWorkerSelect

type WorkerStatus = 'active' | 'paused' | 'revoked'

function publicWorker(worker: Prisma.RegisteredWorkerGetPayload<{ select: typeof workerSelect }>) {
  const { managedKey: _managed, compressionGrants: _compression, ...rest } = worker
  return {
    ...rest,
    online: online(worker, WORKER_ONLINE_MS),
    grants: enrollmentGrantsSchema.parse(worker.grants),
  }
}

function workerNotFound() {
  return new HttpError(HTTP.NOT_FOUND, 'AI_WORKER_NOT_FOUND', 'Worker not found.')
}

type OwnedWorkerKey = { userId: string; id: string }
export async function ownedWorker(db: Prisma.TransactionClient, { userId, id }: OwnedWorkerKey) {
  const worker = await db.registeredWorker.findFirst({
    where: { id, userId, processingGrants: { equals: Prisma.DbNull }, compressionGrants: { equals: Prisma.DbNull } },
    select: workerSelect,
  })
  if (!worker || worker.compressionGrants != null || mediaGrants(worker.grants).length)
    throw workerNotFound()
  return worker
}

export async function lockWorker(tx: Prisma.TransactionClient, { userId, id }: OwnedWorkerKey) {
  // WHY: Take the same lock as claim/lease mutations so no in-flight call can outlive pause or revocation.
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM workers WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
  `
  if (rows.length === 0) throw workerNotFound()
  return await ownedWorker(tx, { userId, id: rows[0].id })
}

export async function listWorkers(userId: string, externalOnly = false) {
  const rows = await prisma.registeredWorker.findMany({
    where: {
      userId,
      processingGrants: { equals: Prisma.DbNull }, compressionGrants: { equals: Prisma.DbNull },
      ...(externalOnly ? { managedKey: null } : {}),
    },
    select: workerSelect,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  return rows
    .filter((row) => row.compressionGrants == null && !mediaGrants(row.grants).length)
    .map(publicWorker)
}

export async function createWorker(
  userId: string,
  input: { name: string; maxConcurrency: number; grants: Grant[] },
) {
  if (!input.grants.every(isApprovedGrant)) {
    throw new HttpError(HTTP.BAD_REQUEST, 'WORKER_PROFILE_MISMATCH', 'Worker profile is not approved.')
  }
  const enrollmentToken = issueToken()
  const worker = await prisma.registeredWorker.create({
    data: {
      ...input,
      userId,
      status: 'pending',
      enrollmentHash: tokenHash(enrollmentToken),
      enrollmentExpiresAt: new Date(Date.now() + ENROLLMENT_MS),
    },
    select: workerSelect,
  })
  return { worker: publicWorker(worker), enrollmentToken }
}

type WorkerStatusOptions = OwnedWorkerKey & { status: WorkerStatus; managed?: boolean }

export async function setWorkerStatus({
  userId,
  id,
  status,
  managed = false,
}: WorkerStatusOptions) {
  const { worker, released } = await workerTransaction(async (tx) => {
    const before = await lockWorker(tx, { userId, id })
    if (managed ? managedLocalGrant(before) === undefined : before.managedKey !== null)
      throw workerNotFound()
    if (before.status === status) return { worker: before, released: 0 }
    if (before.status === 'revoked' || (before.status === 'pending' && status !== 'revoked')) {
      throw new HttpError(
        HTTP.CONFLICT,
        'AI_WORKER_STATUS_CONFLICT',
        'Worker cannot change to that status.',
      )
    }

    const worker = await tx.registeredWorker.update({
      where: { id: before.id, userId },
      data: {
        status,
        ...(status !== 'active' ? { sessionHash: null, sessionExpiresAt: null } : {}),
        ...(status === 'revoked'
          ? { credentialHash: null, enrollmentHash: null, enrollmentExpiresAt: null }
          : {}),
      },
      select: workerSelect,
    })
    if (status === 'active') return { worker, released: 0 }
    const released = await releaseWorkerLeases(tx, { userId, workerId: worker.id, status })
    return { worker, released }
  })
  wakeQueue(released)
  return publicWorker(worker)
}

async function releaseWorkerLeases(
  tx: Prisma.TransactionClient,
  { userId, workerId, status }: { userId: string; workerId: string; status: 'paused' | 'revoked' },
) {
  const leased = { userId, workerId, status: 'leased' }
  const retryableLease = { ...leased, automaticRevoked: false }
  const { count: released } = await tx.aiJob.updateMany({
    where: { ...retryableLease, attempt: { lt: MAX_ATTEMPTS } },
    data: { ...clearedLease, status: 'queued', availableAt: new Date(), errorCode: null },
  })
  await tx.aiJob.updateMany({
    where: { ...retryableLease, attempt: { gte: MAX_ATTEMPTS } },
    data: {
      ...clearedLease,
      status: 'failed',
      errorCode: status === 'paused' ? 'WORKER_PAUSED' : 'WORKER_REVOKED',
    },
  })
  await tx.aiJob.updateMany({
    where: { ...leased, automaticRevoked: true },
    data: { ...clearedAttempt, status: 'cancelled' },
  })
  return released
}
