import type { Server } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { prisma } from '../../config/prisma.js'
import { verifyFileContent } from './content-verification.js'

const IDLE_MS = 3_000
const READ_TIMEOUT_MS = 3_600_000
const RETRY_MS = 2 * READ_TIMEOUT_MS

// WHY: Move the due date before I/O to recover abandoned claims without a long transaction.
export async function verifyNextUpload(signal: AbortSignal) {
  const file = await prisma.file.findFirst({
    where: {
      status: 'active', deletedAt: null, contentSha256: null, verifyAfter: { lte: new Date() },
      connectedAccount: { status: 'connected' }, user: { status: 'active' },
    },
    orderBy: { verifyAfter: 'asc' },
  })
  if (!file || signal.aborted) return false
  const claim = await prisma.file.updateMany({
    where: {
      id: file.id, userId: file.userId, status: 'active', deletedAt: null, contentSha256: null,
      verifyAfter: file.verifyAfter, updatedAt: file.updatedAt,
    },
    data: { verifyAfter: new Date(Date.now() + RETRY_MS), updatedAt: file.updatedAt },
  })
  if (claim.count) await verifyFileContent(file, AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]))
  return true
}

async function runVerification(signal: AbortSignal) {
  while (!signal.aborted) {
    const busy = await verifyNextUpload(signal).catch(() => {
      if (!signal.aborted) process.stderr.write('Upload content verification deferred.\n')
      return false
    })
    if (!busy) await delay(IDLE_MS, undefined, { signal, ref: false }).catch(() => undefined)
  }
}

export function startContentVerification(server: Server) {
  const controller = new AbortController()
  server.once('close', () => controller.abort())
  void runVerification(controller.signal)
}
