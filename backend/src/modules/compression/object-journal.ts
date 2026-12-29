import { recoveryOriginalRetentionEnabled } from '../../config/recovery.js'
import { keepClip } from './review-clips.js'
import { randomUUID } from 'node:crypto'
import type { CompressionJob, CompressionObject, File } from '@prisma/client'
import { mediaConfig } from '../../config/media.js'
import { prisma } from '../../config/prisma.js'
import { syncGoogleQuota } from '../google/google.service.js'
import { conflict, inspectVersion, type ObjectInfo, provider, type StorageContext } from './provider.js'
import { hasValue, session } from './transfer.js'

const DRIVE_TOMBSTONE_LIFETIME_MS = 691_200_000
const DRIVE_TOMBSTONE_RECHECK_MS = 3_600_000

type JournalJob = (CompressionJob & { file: File }) | null
type JournalStorage = { context: StorageContext; store: ReturnType<typeof provider> }

/* WHY: Journal entries outlive deleted jobs. Trust only the stored owner and account,
   and retire originals only after confirming the committed replacement. */
export async function reconcile(row: CompressionObject) {
  const { accountId, userId, objectId, jobId } = row
  const account = await prisma.connectedAccount.findFirst({
    where: { id: accountId, userId, status: 'connected' },
  })
  if (!account || (account.provider === 'google_drive' && !mediaConfig.driveConditionalWrites))
    return
  const job = await prisma.compressionJob.findUnique({
    where: { id: jobId },
    include: { file: true },
  })
  const context: StorageContext = {
    id: job?.fileId ?? jobId,
    userId,
    provider: account.provider,
    connectedAccountId: accountId,
    connectedAccount: account,
    providerFileId: job?.file.providerFileId ?? '',
  }
  const storage = { context, store: provider(context) }
  const referenced = await prisma.file.findFirst({
    where: { connectedAccountId: accountId, providerFileId: objectId },
  })
  if (await reconcileReference(storage, { row, job, referenced })) await closeJournal(row, context)
}

async function reconcileReference(
  storage: JournalStorage,
  {
    row,
    job,
    referenced,
  }: {
    row: CompressionObject
    job: JournalJob
    referenced: File | null
  },
) {
  if (row.state === 'promote') {
    if (!referenced || referenced.id !== job?.fileId || job.status !== 'completed') conflict()
    await promoteReferenced(storage, { row, file: referenced })
    return true
  }
  if (referenced) conflict()
  return await reconcileUnreferenced(storage, { row, job })
}

async function protectRetiredOriginal(userId: string, job: { fileId: string; sourceVersion: string } | null) {
  if (recoveryOriginalRetentionEnabled()) return true
  // WHY: Keep a tracked original even after disabling recovery enrollment.
  return job !== null && (await prisma.mediaRecoveryJob.findFirst({ where: { userId, fileId: job.fileId,
    sourceVersion: job.sourceVersion }, select: { id: true } })) !== null
}

async function markUnreferencedDiscard({ row, job }: { row: CompressionObject; job: JournalJob }) {
  // WHY: Persist discard intent before removing an object whose job may no longer exist.
  if (row.state === 'clip' && keepClip(row, job)) return
  if (job?.objectId !== row.objectId) {
    await prisma.compressionObject.updateMany({ where: { id: row.id, state: row.state }, data: { state: 'discard' } })
  }
}

async function reconcileUnreferenced(
  storage: JournalStorage,
  { row, job }: { row: CompressionObject; job: JournalJob },
) {
  if (row.state === 'retire') {
    if (await protectRetiredOriginal(row.userId, job)) return false
    await verifyReplacement(storage, { row, job })
  } else if (row.state !== 'discard') {
    await markUnreferencedDiscard({ row, job })
    return false
  }
  const sha256 = row.state === 'retire' && row.etag === '""' ? job?.file.originalSha256 : undefined
  return await removeUnreferenced(storage, { row, sha256 })
}

async function promoteReferenced(
  { context, store }: JournalStorage,
  { row, file }: { row: CompressionObject; file: File },
) {
  if (!hasValue(row.etag)) conflict()
  const info = await inspectVersion(context, { id: row.objectId, etag: row.etag, size: row.bytes, sha256: file.contentSha256 })
  verifyObject(info, {
    size: file.sizeBytes,
    checksum: file.checksum,
    etag: context.provider === 's3' ? row.etag : undefined,
  })
  context.checksum = file.checksum
  if (hasValue(file.folderId) && context.provider === 'google_drive') {
    const folder = await prisma.folder.findFirst({
      where: {
        id: file.folderId,
        userId: row.userId,
        connectedAccountId: row.accountId,
        deletedAt: null,
      },
    })
    if (!hasValue(folder?.providerFolderId)) conflict()
    context.targetFolder = folder.providerFolderId
  }
  await store.promote(context, { id: row.objectId, name: file.name, etag: row.etag })
}

async function verifyReplacement(
  { context }: JournalStorage,
  { row, job }: { row: CompressionObject; job: JournalJob },
) {
  if (
    job?.status !== 'completed' ||
    !hasValue(job.objectId) ||
    job.file.providerFileId !== job.objectId ||
    job.file.connectedAccountId !== row.accountId ||
    !hasValue(row.etag)
  )
    conflict()
  if (
    (await prisma.compressionObject.count({ where: { jobId: row.jobId, state: 'promote' } })) !== 0
  )
    conflict()
  const live = await inspectVersion(context, { id: job.objectId, etag: job.outputEtag, size: job.outputBytes, sha256: job.sha256 })
  verifyObject(live, {
    size: job.outputBytes,
    checksum: job.file.checksum,
    etag: context.provider === 's3' ? job.outputEtag : undefined,
  })
}

function verifyObject(
  info: ObjectInfo | null,
  expected: { size: bigint | null; checksum: string | null; etag?: string | null },
) {
  if (
    !info ||
    info.size !== expected.size ||
    info.checksum !== expected.checksum ||
    (expected.etag !== undefined && info.etag !== expected.etag)
  )
    conflict()
}

async function removeUnreferenced(
  { context, store }: JournalStorage,
  { row, sha256 }: { row: CompressionObject; sha256: string | null | undefined },
): Promise<boolean> {
  const hadSession = hasValue(row.session)
  if (hadSession) await store.abort(context, session(row))
  const info = await inspectVersion(context, { id: row.objectId, etag: row.etag, size: row.bytes, sha256 })
  if (info) {
    if (!hasValue(row.etag) || info.etag !== row.etag || info.size !== row.bytes) conflict()
    await store.remove(context, { id: row.objectId, etag: row.etag })
  } else if (
    hadSession &&
    context.provider === 'google_drive' &&
    Date.now() - row.createdAt.getTime() < DRIVE_TOMBSTONE_LIFETIME_MS
  ) {
    // WHY: An abandoned Drive session can still finish in flight during its seven-day lifetime.
    await prisma.compressionObject.updateMany({
      where: { id: row.id, state: 'discard' },
      data: { nextCheck: new Date(Date.now() + DRIVE_TOMBSTONE_RECHECK_MS) },
    })
    return false
  }
  return true
}

async function closeJournal(row: CompressionObject, context: StorageContext) {
  const { accountId } = row
  const where = { id: row.id, state: row.state }
  if (context.provider === 's3') {
    // WHY: Commit quota refresh intent with journal deletion so a failed LIST doesn't replay reconciliation.
    await prisma.$transaction(async (tx) => {
      if (!(await tx.compressionObject.deleteMany({ where })).count) return
      const revision = randomUUID()
      await tx.compressionQuotaRefresh.upsert({
        where: { accountId },
        create: { accountId, revision, nextCheck: new Date() },
        update: { revision },
      })
    })
  } else {
    await prisma.compressionObject.deleteMany({ where })
    await syncGoogleQuota(accountId)
  }
}
