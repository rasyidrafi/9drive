import { enqueueRecoveryInTransaction, recoveryEnabled } from '../recovery/job.js'
import { CompleteMultipartUploadCommand } from '@aws-sdk/client-s3'
import { Prisma, type UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { createAuditLog } from '../../utils/audit.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'
import { enqueueInTransaction } from '../media/queue.js'
import { UPLOAD_MEDIA_PRIORITY, resumablePublication } from './publication.js'
import {
  abortProviderUpload,
  type Config,
  cleanUnknownUpload,
  isS3Error,
  objectMatches,
  type ProviderLease,
  requireAccountId,
  withS3Upload,
} from './s3-multipart-provider.js'
import { recordUsage } from './s3-multipart-space.js'
import {
  busyError,
  claim,
  expiredError,
  hasFinalPart,
  hasUploadId,
  type LockedSession,
  type Manifest,
  manifestOf,
  nextTimestamp,
  progress,
  release,
  scoped,
  snapshot,
  uploadIdOf,
  upstreamError,
} from './s3-multipart-state.js'

async function findOwnedFolder(tx: Prisma.TransactionClient, { folderId, userId }: UploadSession) {
  if (typeof folderId !== 'string' || folderId === '') return null
  return await tx.folder.findFirst({
    where: { id: folderId, userId, deletedAt: null },
    select: { id: true },
  })
}

async function publish(session: UploadSession, { config, key }: { config: Config; key: string }) {
  const committed = await prisma.$transaction(async (tx) => {
    // WHY: Atomically replace the hold with usage, taking locks in admission order.
    await recordUsage(tx, {
      accountId: config.connectedAccountId,
      quota: config.quotaBytes,
      size: session.sizeBytes,
    })
    const changed = await tx.uploadSession.updateMany({
      where: snapshot(session),
      data: {
        status: 'completed',
        cancelRequestedAt: null,
        s3Offset: session.sizeBytes,
        completedAt: new Date(),
        s3UpdatedAt: nextTimestamp(session.s3UpdatedAt),
        s3UploadId: null,
        s3Parts: Prisma.DbNull,
      },
    })
    if (!changed.count) throw busyError()
    const folder = await findOwnedFolder(tx, session)
    const file = await tx.file.create({
      data: {
        ...(await resumablePublication(tx, session)),
        id: session.id,
        userId: session.userId,
        connectedAccountId: config.connectedAccountId,
        folderId: folder?.id ?? null,
        provider: 's3',
        providerFileId: key,
        name: session.fileName,
        mimeType: session.mimeType,
        sizeBytes: session.sizeBytes,
      },
    })
    await enqueueRecoveryInTransaction(tx, { file, enabled: recoveryEnabled() })
    await enqueueInTransaction(tx, { file, priority: UPLOAD_MEDIA_PRIORITY })
    await enqueueAutomaticInTransaction(tx, file)
    return file
  })
  await createAuditLog(session.userId, { action: 'UPLOAD_FILE', entityType: 'file', entityId: committed.id, metadata: {
    name: committed.name,
    size: String(committed.sizeBytes),
  } })
  return progress({ ...session, status: 'completed' })
}

export async function finalize(
  session: UploadSession,
  { manifest, config, client, abortSignal }: ProviderLease & { manifest: Manifest },
) {
  try {
    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: config.bucket,
        Key: manifest.key,
        UploadId: uploadIdOf(session),
        MultipartUpload: {
          Parts: manifest.etags.map((ETag, index) => ({ ETag, PartNumber: index + 1, ChecksumSHA256: manifest.unreported ? undefined : manifest.checksums.at(index) })),
        },
      }),
      { abortSignal },
    )
  } catch (error) {
    // WHY: NoSuchUpload can follow a lost completion reply; verify the exact object before publishing.
    if (
      !(await objectMatches(client, {
        bucket: config.bucket,
        key: manifest.key,
        session,
        abortSignal,
      }))
    ) {
      if (isS3Error(error, { name: 'NoSuchUpload' })) throw expiredError()
      throw upstreamError()
    }
  }
  try {
    return await publish(session, { config, key: manifest.key })
  } catch (error) {
    // WHY: The remote operation settled; publication can retry immediately.
    await release(session).catch(() => undefined)
    throw error
  }
}

async function abortOrPublish(locked: LockedSession, provider: { pending: boolean }) {
  // WHY: Without credentials, keep recovery state rather than assuming cancellation won.
  requireAccountId(locked)
  const manifest = manifestOf(locked)
  return await withS3Upload(locked, {
    work: async ({ config, client, abortSignal }) => {
      const target = { bucket: config.bucket, key: manifest.key, abortSignal }
      provider.pending = true
      if (!hasUploadId(locked.s3UploadId)) {
        await cleanUnknownUpload(client, target)
        provider.pending = false
        return false
      }
      await abortProviderUpload(client, { ...target, uploadId: locked.s3UploadId })
      provider.pending = false
      // WHY: Completion may have beaten cancellation before the DB commit.
      if (
        !hasFinalPart(locked, manifest) ||
        !(await objectMatches(client, { ...target, session: locked }))
      )
        return false
      await publish(locked, { config, key: manifest.key })
      return true
    },
  })
}

export async function abortS3Multipart(session: UploadSession): Promise<'completed' | 'canceled'> {
  if (session.status === 'completed') return 'completed'
  const locked = await claim(session, { allowCancelPending: true })
  if (!locked) {
    const latest = await prisma.uploadSession.findFirst({ where: scoped(session) })
    if (!latest) return 'canceled'
    if (latest.status === 'completed') return 'completed'
    throw busyError()
  }
  let done = false
  const provider = { pending: false }
  try {
    if (await abortOrPublish(locked, provider)) {
      done = true
      return 'completed'
    }
    const deleted = await prisma.uploadSession.deleteMany({ where: snapshot(locked) })
    if (!deleted.count) throw busyError()
    done = true
    return 'canceled'
  } finally {
    // WHY: Restore the inactivity date after settled failures so expiry can retry on its next sweep.
    if (!done && !provider.pending)
      await prisma.uploadSession
        .updateMany({
          where: snapshot(locked),
          data: { status: session.status, s3UpdatedAt: session.s3UpdatedAt },
        })
        .catch(() => undefined)
  }
}
