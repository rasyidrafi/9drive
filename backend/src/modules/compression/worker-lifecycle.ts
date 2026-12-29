import type { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { workerTransaction } from '../workers/runtime.js'
import { attemptTiming, resetAttempt } from './attempt.js'
import { lockWorker, parseStoredTasks, validationError } from './auth.js'
import { builtinRoutingId } from './routing.js'

const MAX_WORKER_ID_LENGTH = 64
const MAX_ATTEMPTS = 3

function workerNotFound(): never {
  throw new HttpError(HTTP.NOT_FOUND, 'COMPRESSION_WORKER_NOT_FOUND', 'Worker not found.')
}

function workerConflict(): never {
  throw new HttpError(
    HTTP.CONFLICT,
    'COMPRESSION_WORKER_STATUS_CONFLICT',
    'Worker cannot change to that status.',
  )
}

type WorkerAction = 'pause' | 'resume' | 'revoke'

async function releaseActive(
  tx: Prisma.TransactionClient,
  { userId, workerId, action }: { userId: string; workerId: string; action: 'pause' | 'revoke' },
) {
  // WHY: Lock jobs before staging rows. Parked outputs belong to the trusted queue, not the encoder.
  const active = await tx.$queryRaw<{ id: string; attempt: number }[]>`
    SELECT id, attempt FROM compression_jobs WHERE userId = ${userId} AND workerId = ${workerId}
      AND status = 'leased' FOR UPDATE`
  for (const job of active) {
    await tx.compressionJob.update({
      where: { id: job.id },
      data: {
        ...resetAttempt,
        ...attemptTiming(job.attempt < MAX_ATTEMPTS),
        status: job.attempt < MAX_ATTEMPTS ? 'queued' : 'failed',
        availableAt: new Date(),
        errorCode: action === 'pause' ? 'WORKER_PAUSED' : 'WORKER_REVOKED',
      },
    })
    await tx.compressionObject.updateMany({
      where: { jobId: job.id, state: 'uploading' },
      data: { state: 'discard', nextCheck: new Date() },
    })
  }
}

function isWorkerAction(action: unknown): action is WorkerAction {
  return action === 'pause' || action === 'resume' || action === 'revoke'
}

function needsStatusChange(action: WorkerAction, status: string): boolean {
  if (action === 'revoke') return true
  if (status !== 'active' && status !== 'paused') workerConflict()
  return action === 'resume' ? status === 'paused' : status === 'active'
}

export async function manage({
  userId,
  id,
  action,
}: {
  userId: string
  id: string
  action: WorkerAction
}): Promise<void> {
  if (!isWorkerAction(action)) validationError()
  if (typeof id !== 'string' || !id || id.length > MAX_WORKER_ID_LENGTH) workerNotFound()
  if (id === builtinRoutingId) workerNotFound()

  await workerTransaction(async (tx) => {
    if (!(await lockWorker(tx, { id, userId }))) workerNotFound()
    const row = await tx.registeredWorker.findFirst({
      where: { id, userId, managedKey: null },
      select: { id: true, status: true, compressionGrants: true },
    })
    if (!row || parseStoredTasks(row.compressionGrants).length === 0) workerNotFound()

    if (!needsStatusChange(action, row.status)) return
    if (action === 'resume') {
      await tx.registeredWorker.update({
        where: { id: row.id },
        data: { status: 'active', compressionCooldownUntil: null },
      })
      return
    }
    await tx.registeredWorker.update({
      where: { id: row.id },
      data:
        action === 'pause'
          ? { status: 'paused', compressionHeartbeatAt: null }
          : { status: 'revoked', credentialHash: null, compressionHeartbeatAt: null },
    })
    await releaseActive(tx, { userId, workerId: row.id, action })
  })
}
