import { prisma } from '../../config/prisma.js'
import { cleanPrivateArtifacts } from '../s3/private-artifacts.js'
import { syncS3Quota } from '../s3/s3.service.js'
import { coalesceQuotaScan, quotaRefreshCutoff, quotaScanInProgress } from '../uploads/quota-scan-plan.js'
import { randomUUID } from 'node:crypto'
import { reconcile } from './object-journal.js'
import { decide, endAttempt } from './publication.js'
import { HttpError } from '../../utils/http-error.js'

const JOURNAL_RETRY_MS = 120_000
const PUBLICATION_RETRY_MS = 60_000
const MAINTENANCE_INTERVAL_MS = 10_000

const refreshBatch = 2
const recentSessionMs = 1_800_000

// WHY: Warm only active, capped buckets. A unique account marker lets multiple API
// WHY: instances share work without overwriting retries or newer accounting changes.
async function queueExpiringQuotas(now: Date) {
  const due = await prisma.storageAccount.findMany({
    where: {
      lastSyncedAt: { lte: quotaRefreshCutoff(now) },
      connectedAccount: {
        status: 'connected', provider: 's3', compressionQuotaRefresh: null,
        s3StorageConfig: { status: 'active', quotaBytes: { not: null } },
        user: { status: 'active', sessions: { some: { revokedAt: null, expiresAt: { gt: now },
          updatedAt: { gte: new Date(now.getTime() - recentSessionMs) } } } },
      },
    },
    orderBy: [{ lastSyncedAt: 'asc' }, { connectedAccountId: 'asc' }],
    select: { connectedAccountId: true },
    take: refreshBatch,
  })
  if (!due.length) return
  await prisma.compressionQuotaRefresh.createMany({
    data: due.map(row => ({ accountId: row.connectedAccountId, revision: randomUUID(), nextCheck: now })),
    skipDuplicates: true,
  })
}

async function refreshS3Quotas() {
  const pending = await prisma.compressionQuotaRefresh.findMany({
    where: { nextCheck: { lte: new Date() }, account: { provider: 's3', status: 'connected', s3StorageConfig: { status: 'active' } } },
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
      // WHY: An existing foreground scan may predate this marker. Keep it for a later pass.
      if (quotaScanInProgress(marker.accountId)) continue
      await coalesceQuotaScan(marker.accountId, async () => { await syncS3Quota(marker.accountId, AbortSignal.timeout(JOURNAL_RETRY_MS)) })
      // WHY: A concurrent reconciliation can dirty the account again while LIST is in flight.
      await prisma.compressionQuotaRefresh.deleteMany({ where: { ...marker, nextCheck } })
    } catch {
      console.warn('[compression] S3 quota refresh deferred.')
    }
  }
}

async function expireLeases() {
  const now = new Date()
  const expired = await prisma.compressionJob.findMany({
    where: { status: 'leased', leaseExpiresAt: { lte: now } },
    take: 50,
  })
  for (const job of expired)
    await endAttempt(job, { code: 'LEASE_EXPIRED', outcome: 'retry', expired: true }).catch(
      () => undefined,
    )
}

async function maintainReviews() {
  const now = new Date()
  const automatic = await prisma.compressionJob.findMany({
    where: { status: 'review', mode: 'replace-v2', availableAt: { lte: now },
      OR: [{ errorCode: null }, { errorCode: 'PUBLICATION_BLOCKED' }] },
    take: 30,
    orderBy: { availableAt: 'asc' },
  })
  for (const job of automatic) {
    await decide({ userId: job.userId, id: job.id, action: 'replace' }).catch(async (error: unknown) => {
      const code = error instanceof HttpError && ['DIRECT_STORAGE_UNSUPPORTED', 'COMPRESSION_STALE'].includes(error.code)
        ? error.code : 'PUBLICATION_BLOCKED'
      await prisma.compressionJob.updateMany({
        where: { id: job.id, status: 'review', mode: 'replace-v2' },
        data: { errorCode: code, availableAt: new Date(Date.now() + PUBLICATION_RETRY_MS) },
      })
    })
  }
  const pending = await prisma.compressionJob.findMany({
    where: {
      status: 'review',
      mode: { in: ['review', 'replace'] },
      availableAt: { lte: now },
      expiresAt: { lte: now },
    },
    take: 30,
    orderBy: { availableAt: 'asc' },
  })
  for (const job of pending) {
    await decide({ userId: job.userId, id: job.id, action: 'discard' }).catch(async () => {
      await prisma.compressionJob.updateMany({
        where: { id: job.id, status: 'review' },
        data: {
          errorCode: 'PUBLICATION_BLOCKED',
          availableAt: new Date(Date.now() + PUBLICATION_RETRY_MS),
        },
      })
    })
  }
}

async function maintainObjects() {
  const rows = await prisma.compressionObject.findMany({
    where: { nextCheck: { lte: new Date() }, state: { notIn: ['retained'] } },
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
}

async function maintainQuotas() {
  await queueExpiringQuotas(new Date()).catch(() => console.warn('[storage] Proactive quota refresh deferred.'))
  await refreshS3Quotas()
}

// WHY: A slow provider must not stop lease expiry or spawn overlapping copies of the same task.
function independentTask(name: string, run: () => Promise<unknown>) {
  let busy = false
  return async () => {
    if (busy) return
    busy = true
    try {
      await run()
    } catch {
      console.warn(`[compression] ${name} maintenance deferred.`)
    } finally {
      busy = false
    }
  }
}

const leases = independentTask('Lease', expireLeases)
const reviews = independentTask('Review', maintainReviews)
const objects = independentTask('Object', maintainObjects)
const quotas = independentTask('Quota', maintainQuotas)
const artifacts = independentTask('Artifact', cleanPrivateArtifacts)

export async function maintainCompression() {
  await Promise.all([leases(), reviews(), objects().then(quotas)])
}

export function startCompression() {
  const tick = () => {
    void maintainCompression()
    void artifacts()
  }
  setInterval(tick, MAINTENANCE_INTERVAL_MS).unref()
  tick()
}
