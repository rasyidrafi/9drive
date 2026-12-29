import type { File, Prisma } from '@prisma/client'
import { recoveryDeliveryEnabled } from '../../config/recovery.js'
import { prisma } from '../../config/prisma.js'
import { sourceVersion } from '../media/version.js'
import { recoveryPublication, type RecoveryPublication } from './publication.js'

export async function lookupRecoveryPresentation(file: File, db: Pick<Prisma.TransactionClient, 'mediaRecoveryJob'> = prisma): Promise<RecoveryPublication | undefined> {
  if (!recoveryDeliveryEnabled() || file.contentSha256 === null || file.contentSha256 === '' || file.pendingSha256 !== null) return undefined
  const job = await db.mediaRecoveryJob.findFirst({
    where: {
      userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file), sourceSha256: file.contentSha256,
      status: 'READY', artifactKey: { not: null }, outcome: { in: ['NORMAL', 'REPAIRED', 'PARTIAL'] },
      file: {
        id: file.id, userId: file.userId, provider: file.provider, connectedAccountId: file.connectedAccountId,
        providerFileId: file.providerFileId, checksum: file.checksum, sizeBytes: file.sizeBytes, mimeType: file.mimeType,
        status: 'active', deletedAt: null, pendingSha256: null, contentSha256: file.contentSha256,
        connectedAccount: { userId: file.userId, provider: file.provider, status: 'connected' }, user: { status: 'active' },
      },
    },
    orderBy: [{ policyVersion: 'desc' }, { completedAt: 'desc' }],
  })
  return job === null ? undefined : recoveryPublication(job)
}
