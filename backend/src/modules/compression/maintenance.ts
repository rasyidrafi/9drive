import { randomUUID } from 'node:crypto'
import type { CompressionObject } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { syncGoogleQuota } from '../google/google.service.js'
import { syncS3Quota } from '../s3/s3.service.js'
import { conflict, provider, type StorageContext } from './provider.js'
import { decide, endAttempt } from './publication.js'
import { session } from './transfer.js'

// Journal rows survive deletion of the file/job. The key and account are never
// taken from a worker. Retire is authorized only by a committed pointer swap.
async function reconcile(row: CompressionObject) {
  const { accountId, userId, objectId, jobId } = row
  const account = await prisma.connectedAccount.findFirst({ where: { id: accountId, userId, status: 'connected' } })
  if (!account || (account.provider === 'google_drive' && process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES !== 'true')) return
  const job = await prisma.compressionJob.findUnique({ where: { id: jobId }, include: { file: true } })
  const context: StorageContext = { id: job?.fileId ?? jobId, userId, provider: account.provider,
    connectedAccountId: accountId, connectedAccount: account, providerFileId: job?.file.providerFileId ?? '' }
  const store = provider(context)
  const referenced = await prisma.file.findFirst({ where: { connectedAccountId: accountId, providerFileId: objectId } })
  if (row.state === 'promote') {
    if (!referenced || !row.etag || referenced.id !== job?.fileId || job.status !== 'completed') conflict()
    const info = await store.inspect(context, objectId)
    if (!info || info.size !== referenced.sizeBytes || info.checksum !== referenced.checksum ||
      (account.provider === 's3' && info.etag !== row.etag)) conflict()
    context.checksum = referenced.checksum
    if (referenced.folderId && account.provider === 'google_drive') {
      const folder = await prisma.folder.findFirst({ where: { id: referenced.folderId, userId,
        connectedAccountId: accountId, deletedAt: null } })
      if (!folder?.providerFolderId) conflict()
      context.targetFolder = folder.providerFolderId
    }
    await store.promote(context, objectId, referenced.name, row.etag)
  } else {
    if (referenced) conflict()
    if (row.state === 'retire') {
      if (!job || job.status !== 'completed' || !job.objectId || job.file.providerFileId !== job.objectId ||
        job.file.connectedAccountId !== accountId || !row.etag || await prisma.compressionObject.count({ where: { jobId, state: 'promote' } })) conflict()
      const live = await store.inspect(context, job.objectId)
      if (!live || live.size !== job.outputBytes || live.checksum !== job.file.checksum ||
        (account.provider === 's3' && live.etag !== job.outputEtag)) conflict()
    } else if (row.state !== 'discard') {
      if (job?.objectId === objectId) return
      // Never discard an object solely because a concurrent query saw no job.
      await prisma.compressionObject.updateMany({ where: { id: row.id, state: row.state }, data: { state: 'discard' } })
      return
    }
    if (row.session) await store.abort(context, session(row))
    const info = await store.inspect(context, objectId)
    // An abandoned Drive session can still finish in flight. Retain its
    // tombstone through the seven-day upload lifetime plus a safety margin.
    if (!info && row.session && account.provider === 'google_drive' && Date.now() - row.createdAt.getTime() < 8 * 86400_000) {
      await prisma.compressionObject.updateMany({ where: { id: row.id, state: 'discard' },
        data: { nextCheck: new Date(Date.now() + 3600_000) } })
      return
    }
    if (info) {
      if (!row.etag || info.etag !== row.etag || info.size !== row.bytes) conflict()
      await store.remove(context, objectId, row.etag)
    }
  }
  const where = { id: row.id, state: row.state }
  if (account.provider === 's3') {
    // Retire the object journal and record the pending quota refresh atomically.
    // A failed LIST can then be retried without replaying object reconciliation.
    await prisma.$transaction(async tx => {
      if (!(await tx.compressionObject.deleteMany({ where })).count) return
      const revision = randomUUID()
      await tx.compressionQuotaRefresh.upsert({ where: { accountId },
        create: { accountId, revision, nextCheck: new Date() }, update: { revision } })
    })
  } else {
    await prisma.compressionObject.deleteMany({ where })
    await syncGoogleQuota(accountId)
  }
}

async function refreshS3Quotas() {
  const pending = await prisma.compressionQuotaRefresh.findMany({
    where: { nextCheck: { lte: new Date() } }, take: 50, orderBy: { nextCheck: 'asc' },
  })
  for (const marker of pending) {
    const nextCheck = new Date(Date.now() + 120_000)
    const claimed = await prisma.compressionQuotaRefresh.updateMany({ where: marker, data: { nextCheck } })
    if (!claimed.count) continue
    try {
      await syncS3Quota(marker.accountId)
      // A reconciliation that commits during the scan dirties the account again.
      await prisma.compressionQuotaRefresh.deleteMany({ where: { ...marker, nextCheck } })
    } catch {
      console.warn('[compression] S3 quota refresh deferred.')
    }
  }
}

export async function maintainCompression() {
  const now = new Date()
  const expired = await prisma.compressionJob.findMany({ where: { status: { in: ['leased','validating'] },
    leaseExpiresAt: { lte: now } }, take: 50 })
  for (const job of expired) await endAttempt(job, 'LEASE_EXPIRED', 'retry', true).catch(() => {})
  const pending = await prisma.compressionJob.findMany({ where: { status: 'review', availableAt: { lte: now },
    OR: [{ expiresAt: { lte: now } }, { mode: 'replace' }] }, take: 30, orderBy: { availableAt: 'asc' } })
  for (const job of pending) {
    const action = job.expiresAt && job.expiresAt <= now ? 'discard' : 'replace'
    await decide(job.userId, job.id, action).catch(async () => {
      await prisma.compressionJob.updateMany({ where: { id: job.id, status: 'review' },
        data: { errorCode: 'PUBLICATION_BLOCKED', availableAt: new Date(Date.now() + 60_000) } })
    })
  }
  const rows = await prisma.compressionObject.findMany({ where: { nextCheck: { lte: new Date() } }, take: 50, orderBy: { nextCheck: 'asc' } })
  for (const row of rows) {
    const locked = await prisma.compressionObject.updateMany({ where: { id: row.id, state: row.state, nextCheck: row.nextCheck },
      data: { nextCheck: new Date(Date.now() + 120_000) } })
    if (locked.count) await reconcile(row).catch(() => console.warn('[compression] Object reconciliation deferred.'))
  }
  await refreshS3Quotas()
}
export function startCompression() {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try { await maintainCompression() } catch { console.warn('[compression] Maintenance deferred.') }
    finally { busy = false }
  }
  setInterval(tick, 10_000).unref()
  void tick()
}
