import type { Prisma, RegisteredWorker } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { workerTransaction } from '../workers/runtime.js'
import { allowsExecutor } from '../workers/executor-mode.js'
import { isBuiltinAiWorker } from './routing.js'

type Tx = Prisma.TransactionClient

export function plusMs(date: Date, ms: number) {
  return new Date(date.getTime() + ms)
}

function invalidWorkerSession() {
  return new HttpError(HTTP.UNAUTHORIZED, 'WORKER_AUTH_INVALID', 'Worker authentication failed.')
}

export async function databaseTime(tx: Tx) {
  const [row] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  return row.ts
}

export async function inWorkerTransaction<T>(
  authenticated: RegisteredWorker,
  run: (tx: Tx, worker: RegisteredWorker) => Promise<T>,
) {
  return await workerTransaction(async (tx) => {
    // WHY: Serialize claims and lease actions with session rotation, pause and revocation without holding the lock while polling.
    const locks = await tx.$queryRaw<Array<{ id: string } | null>>`
      SELECT id FROM workers WHERE id = ${authenticated.id} AND compressionGrants IS NULL AND processingGrants IS NULL FOR UPDATE
    `
    if (locks.at(0) == null) throw invalidWorkerSession()
    const worker = await tx.registeredWorker.findUniqueOrThrow({ where: { id: authenticated.id } })
    const owners = await tx.$queryRaw<{ status: string; role: string }[]>`
      SELECT status, role FROM users WHERE id = ${worker.userId} FOR SHARE
    `
    const owner = owners.at(0)
    if (
      owner?.status !== 'active' ||
      owner.role !== 'admin' ||
      !allowsExecutor(isBuiltinAiWorker(worker)) ||
      !hasMatchingSession(worker, authenticated) ||
      worker.sessionExpiresAt == null ||
      worker.sessionExpiresAt <= (await databaseTime(tx))
    ) {
      throw invalidWorkerSession()
    }
    return await run(tx, worker)
  })
}

function hasMatchingSession(worker: RegisteredWorker, authenticated: RegisteredWorker) {
  return (
    worker.status === 'active' &&
    worker.processingGrants == null && worker.compressionGrants == null &&
    worker.userId === authenticated.userId &&
    typeof worker.sessionHash === 'string' &&
    worker.sessionHash !== '' &&
    worker.sessionHash === authenticated.sessionHash
  )
}
