import type { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

type Transfer = { fileId: string; userId: string; previous: string; version: string }

// WHY: The caller holds the owner and file locks. Do not retire a live worker's input.
// WHY: The automatic publisher retries; a manual approval can be retried without re-encoding.
export async function prepareFrameTransfer(tx: Prisma.TransactionClient, { fileId, userId, previous, version }: Transfer) {
  await tx.$queryRaw`SELECT fileId FROM thumbnail_overrides WHERE fileId = ${fileId} FOR UPDATE`
  const now = new Date()
  const lease = { fileId, userId, status: 'leased', leaseExpiresAt: { gt: now } }
  if (await tx.mediaJob.count({ where: { ...lease, sourceVersion: previous } }) ||
    await tx.aiJob.count({ where: lease }) ||
    await tx.processingJob.count({ where: { sourceFileId: fileId, userId, sourceVersion: previous,
      status: { in: ['queued', 'leased'] }, expiresAt: { gt: now } } }) ||
    await tx.thumbnailOverride.count({ where: { fileId, requestSource: previous, requestStatus: 'running', claimExpiresAt: { gt: now } } })) {
    throw new HttpError(HTTP.CONFLICT, 'COMPRESSION_SOURCE_BUSY', 'Media processing is still using this file. Retry shortly.')
  }
  await tx.savedFrame.updateMany({ where: { fileId, sourceVersion: previous }, data: { sourceVersion: version } })
  await tx.thumbnailOverride.updateMany({ where: { fileId, requestSource: previous, requestStatus: { in: ['queued', 'running'] } },
    data: { requestSource: version, requestStatus: 'queued', claimToken: null, claimExpiresAt: null } })
}
