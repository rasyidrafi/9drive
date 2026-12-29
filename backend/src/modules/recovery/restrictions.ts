import { prisma } from '../../config/prisma.js'
import type { Prisma } from '@prisma/client'
import { recoveryRestrictionsEnabled } from '../../config/recovery.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion, type MediaSource } from '../media/version.js'

export async function requiresRecoveryPresentation(file: MediaSource, db: Pick<Prisma.TransactionClient, 'mediaRecoveryJob'> = prisma): Promise<boolean> {
  if (!recoveryRestrictionsEnabled()) return false
  const current = await db.mediaRecoveryJob.findFirst({ where: {
    userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file),
    OR: [
      { status: 'READY', outcome: { in: ['REPAIRED', 'PARTIAL'] } },
      { status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', reasonCode: 'AMBIGUOUS_PRESENTATION' },
    ],
    file: { status: 'active', deletedAt: null, pendingSha256: null, user: { status: 'active' }, connectedAccount: { status: 'connected' } },
  }, select: { sourceSha256: true, file: { select: { contentSha256: true } } } })
  return current !== null && current.sourceSha256 !== null && current.sourceSha256 === current.file.contentSha256
}

export async function assertLegacyPreviewAllowed(file: MediaSource): Promise<void> {
  if (await requiresRecoveryPresentation(file)) {
    throw new HttpError(HTTP.NOT_FOUND, 'PREVIEW_UNAVAILABLE', 'This preview is not available.')
  }
}
