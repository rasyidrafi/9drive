import type { File, Prisma, UploadSession } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion } from '../media/version.js'

export const uploadDigestMismatch = 'UPLOAD_DIGEST_MISMATCH'
export const integrityFailed = 'integrity_failed'
export const ownerFileStatus = { in: ['active', integrityFailed] }

function mismatch(): never {
  throw new HttpError(HTTP.CONFLICT, uploadDigestMismatch, 'Stored bytes differ from the selected file. Upload the file again.')
}

export function assertUploadIntegrity(session: Pick<UploadSession, 'status'>) {
  if (session.status === integrityFailed) mismatch()
}

export function hasDigestMismatch(file: Partial<Pick<File, 'status' | 'contentSha256' | 'pendingSha256'>>) {
  // WHY: Moving a quarantined file to trash changes its status, but restoring it must preserve quarantine.
  return file.status === integrityFailed || (file.pendingSha256 != null && file.contentSha256 != null &&
    file.pendingSha256 !== file.contentSha256)
}

export function assertUploadVerified(file: Partial<Pick<File, 'status' | 'pendingSha256' | 'contentSha256'>>) {
  if (hasDigestMismatch(file)) mismatch()
  if (file.pendingSha256 != null) {
    throw new HttpError(HTTP.CONFLICT, 'UPLOAD_VERIFICATION_PENDING', 'File verification is still in progress.')
  }
}

export async function rejectUploadPublication(tx: Prisma.TransactionClient, file: File) {
  const { id: fileId, userId, pendingSha256 } = file
  if (pendingSha256 === null) throw new Error('Expected upload digest required')
  const identity = { fileId, userId, sourceVersion: sourceVersion(file) }
  const completedAt = new Date()
  const stopped = { leaseHash: null, leaseExpiresAt: null, errorCode: uploadDigestMismatch, completedAt }
  await tx.uploadSession.updateMany({
    where: { id: fileId, userId, targetConnectedAccountId: file.connectedAccountId, status: 'completed', expectedSha256: pendingSha256 },
    data: { status: integrityFailed, errorMessage: uploadDigestMismatch },
  })
  await tx.compressionJob.updateMany({ where: { ...identity, status: 'queued', leaseHash: null, objectId: null },
    data: { status: 'failed', errorCode: uploadDigestMismatch, completedAt } })
  await tx.mediaRecoveryJob.updateMany({ where: { ...identity, status: 'WAITING_SOURCE' },
    data: { status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', reasonCode: uploadDigestMismatch, completedAt } })
  await tx.mediaJob.updateMany({ where: { ...identity, status: { in: ['queued', 'leased'] } },
    data: { ...stopped, status: 'cancelled' } })
  await tx.aiJob.updateMany({ where: { userId, fileId, status: { in: ['queued', 'leased'] } },
    data: { ...stopped, status: 'failed' } })
  await tx.archiveJob.updateMany({ where: { userId, status: 'queued', sources: { array_contains: [{ id: fileId }] } },
    data: { status: 'failed' } })
}
