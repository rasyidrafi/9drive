import { createHash } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'

const BASE_RETRY_DELAY_MS = 5000
const MAX_RETRY_DELAY_MS = 60_000
const MAX_LOCK_RETRY_ATTEMPTS = 3

export function tokenHash(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

export function retryDelay(attempt: number): number {
  return Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** Math.max(0, attempt - 1))
}

export function online(worker: { status: string; lastSeenAt: Date | null }, freshnessMs: number): boolean {
  return worker.status === 'active' && !!worker.lastSeenAt && Date.now() - worker.lastSeenAt.getTime() < freshnessMs
}

// WHY: Retry only transient lock failures. Transactions must not perform external I/O.
export async function workerTransaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 })
    } catch (error) {
      const transient = error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2034' ||
        (error.code === 'P2010' && ['1205', '1213'].includes(String(error.meta?.code))))
      if (attempt >= MAX_LOCK_RETRY_ATTEMPTS || !transient) throw error
    }
  }
}
