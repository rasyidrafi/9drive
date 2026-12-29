import { integrityFailed, rejectUploadPublication } from './integrity.js'
import type { VerifiedType } from '../recovery/verified-type.js'
import { DirectStorageUnsupported } from '../s3/direct-requirements.js'
import { compressionTaskFor, enqueueAutomaticInTransaction } from '../compression/queue.js'
import { enqueueInTransaction } from '../media/queue.js'
import { sourceVersion } from '../media/version.js'
import { UPLOAD_MEDIA_PRIORITY } from './publication.js'
import { recoveryEnabled, sourceVerifiedInTransaction } from '../recovery/job.js'
import type { File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { authorizeRecoveryPublication, type PinnedRecoveryWorker } from '../recovery/remote-auth.js'

function currentVersion(file: File): Prisma.FileWhereInput {
  const { id, userId, connectedAccountId, provider, providerFileId, sizeBytes, checksum, mimeType,
    compressedVersion, contentSha256, pendingSha256 } = file
  return {
    id, userId, connectedAccountId, provider, providerFileId, sizeBytes, checksum, mimeType,
    compressedVersion, contentSha256, pendingSha256, status: 'active', deletedAt: null,
    connectedAccount: { userId, provider, status: 'connected' }, user: { status: 'active' },
  }
}

type Proof = { digest: string; pinned: PinnedRecoveryWorker; detectedType?: VerifiedType }

function correctedType(file: File, type: VerifiedType | undefined) {
  if (!type || file.compressedVersion !== null || file.mimeType.toLowerCase() === type) return undefined
  // WHY: Do not relabel documents that use ZIP containers or audio that already has a specific type.
  if (!compressionTaskFor(type) && !compressionTaskFor(file.mimeType, file.name)) return undefined
  return type
}

async function updateQueues(tx: Prisma.TransactionClient, { previous, file }: { previous: File; file: File }) {
  const identity = { userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(previous) }
  const task = compressionTaskFor(file.mimeType)
  // WHY: The queue cannot lease unverified uploads. Keep priority, user-selected worker and policy intact.
  await tx.compressionJob.updateMany({ where: { ...identity, status: 'queued', leaseHash: null, objectId: null },
    data: task ? { sourceVersion: sourceVersion(file), task, mimeType: file.mimeType }
      : { status: 'failed', errorCode: 'NOT_VISUAL_MEDIA', completedAt: new Date() } })
  if (task) await tx.mediaRecoveryJob.updateMany({ where: { ...identity, status: 'WAITING_SOURCE' }, data: { status: 'SUPERSEDED' } })
  await tx.mediaJob.updateMany({ where: { ...identity, status: { in: ['queued', 'leased'] } },
    data: { status: 'cancelled', leaseHash: null, leaseExpiresAt: null, completedAt: new Date() } })
  if (task) {
    await enqueueInTransaction(tx, { file, priority: UPLOAD_MEDIA_PRIORITY })
    await enqueueAutomaticInTransaction(tx, file)
  }
}

async function quarantine(tx: Prisma.TransactionClient, { where, file, digest }: {
  where: Prisma.FileWhereInput; file: File; digest: string
}) {
  // WHY: Accept the worker's evidence once while retaining the object and both hashes for reconciliation.
  const saved = await tx.file.updateMany({ where, data: {
    status: integrityFailed, contentSha256: digest, verifyAfter: null,
  } })
  if (saved.count !== 1) return false
  await rejectUploadPublication(tx, file)
  return true
}

async function scheduleRecovery(tx: Prisma.TransactionClient, { previous, verified, detectedType }: {
  previous: File; verified: File; detectedType?: VerifiedType
}) {
  if (detectedType === undefined || compressionTaskFor(detectedType)) {
    await sourceVerifiedInTransaction(tx, { file: verified, enabled: recoveryEnabled() })
    return
  }
  await tx.mediaRecoveryJob.updateMany({ where: { userId: previous.userId, fileId: previous.id,
    sourceVersion: sourceVersion(previous), status: 'WAITING_SOURCE' },
    data: { status: 'NOT_MEDIA', outcome: 'NOT_MEDIA', reasonCode: 'NOT_VISUAL_MEDIA' } })
}

export async function acceptVerifiedDigest(file: File, { digest, pinned, detectedType }: Proof) {
  if (file.provider !== 's3' || !/^[a-f0-9]{64}$/.test(digest)) return false
  return await prisma.$transaction(async tx => {
    if (!await authorizeRecoveryPublication(tx, { pinned, ownerId: file.userId })) return false
    const where = { ...currentVersion(file), verifyAfter: file.verifyAfter }
    if (file.pendingSha256 !== null && file.pendingSha256 !== digest) return await quarantine(tx, { where, file, digest })
    const mimeType = correctedType(file, detectedType)
    const updated = await tx.file.updateMany({ where, data: {
      contentSha256: digest, pendingSha256: null, verifyAfter: null,
      ...(mimeType && { mimeType, storageMimeType: file.storageMimeType ?? file.mimeType }),
      ...(file.compressedVersion === null ? { originalSha256: digest, originalSizeBytes: file.sizeBytes } : {}),
    } })
    if (updated.count !== 1) return false
    await tx.connectedAccount.updateMany({ where: { id: file.connectedAccountId, userId: file.userId,
      lastError: new DirectStorageUnsupported().message }, data: { lastError: null } })
    const verified = await tx.file.findUniqueOrThrow({ where: { id: file.id } })
    if (mimeType) await updateQueues(tx, { previous: file, file: verified })
    await scheduleRecovery(tx, { previous: file, verified, detectedType })
    return true
  })
}
