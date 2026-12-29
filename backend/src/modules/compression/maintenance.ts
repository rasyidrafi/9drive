import { recoveryOriginalRetentionEnabled } from '../../config/recovery.js'
import { prisma } from '../../config/prisma.js'
import { syncS3Quota } from '../s3/s3.service.js'
import { reconcile } from './object-journal.js'
import { decide, endAttempt } from './publication.js'
import { env } from '../../config/env.js'
import { runValidator } from './validation-loop.js'

const JOURNAL_RETRY_MS = 120_000
const PUBLICATION_RETRY_MS = 60_000
const MAINTENANCE_INTERVAL_MS = 10_000

async function refreshS3Quotas() {
  const pending = await prisma.compressionQuotaRefresh.findMany({
    where: { nextCheck: { lte: new Date() } },
    take: 50,
    orderBy: { nextCheck: 'asc' },
  })
  for (const marker of pending) {
    const nextCheck = new Date(Date.now() + JOURNAL_RETRY_MS)
    const claimed = await prisma.compressionQuotaRefresh.updateMany({
      where: marker,
      data: { nextCheck },
    })
    if (!claimed.count) continue
    try {
      await syncS3Quota(marker.accountId)
      // WHY: A concurrent reconciliation can dirty the account again while LIST is in flight.
      await prisma.compressionQuotaRefresh.deleteMany({ where: { ...marker, nextCheck } })
    } catch {
      console.warn('[compression] S3 quota refresh deferred.')
    }
  }
}

export async function maintainCompression() {
  const now = new Date()
  const retainOriginals = recoveryOriginalRetentionEnabled()
  // WHY: Only compression leases expire here; validating jobs are drained by the trusted queue.
  const expired = await prisma.compressionJob.findMany({
    where: { status: 'leased', leaseExpiresAt: { lte: now } },
    take: 50,
  })
  for (const job of expired)
    await endAttempt(job, { code: 'LEASE_EXPIRED', outcome: 'retry', expired: true }).catch(
      () => undefined,
    )
  const pending = await prisma.compressionJob.findMany({
    where: {
      status: 'review',
      availableAt: { lte: now },
      OR: [{ expiresAt: { lte: now } }, ...(retainOriginals ? [] : [{ mode: 'replace' }])] ,
    },
    take: 30,
    orderBy: { availableAt: 'asc' },
  })
  for (const job of pending) {
    const action = job.expiresAt && job.expiresAt <= now ? 'discard' : 'replace'
    await decide({ userId: job.userId, id: job.id, action }).catch(async () => {
      await prisma.compressionJob.updateMany({
        where: { id: job.id, status: 'review' },
        data: {
          errorCode: 'PUBLICATION_BLOCKED',
          availableAt: new Date(Date.now() + PUBLICATION_RETRY_MS),
        },
      })
    })
  }
  const rows = await prisma.compressionObject.findMany({
    where: { nextCheck: { lte: new Date() }, ...(retainOriginals ? { state: { not: 'retire' } } : {}) },
    take: 50,
    orderBy: { nextCheck: 'asc' },
  })
  for (const row of rows) {
    const locked = await prisma.compressionObject.updateMany({
      where: { id: row.id, state: row.state, nextCheck: row.nextCheck },
      data: { nextCheck: new Date(Date.now() + JOURNAL_RETRY_MS) },
    })
    if (locked.count)
      await reconcile(row).catch(() =>
        console.warn('[compression] Object reconciliation deferred.'),
      )
  }
  await refreshS3Quotas()
}
export function startCompression() {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      await maintainCompression()
    } catch {
      console.warn('[compression] Maintenance deferred.')
    } finally {
      busy = false
    }
  }
  setInterval(() => {
    void tick()
  }, MAINTENANCE_INTERVAL_MS).unref()
  void tick()

  if (env.COMPRESSION_VALIDATION_MODE === 'embedded') void runValidator({ standalone: false })
}
