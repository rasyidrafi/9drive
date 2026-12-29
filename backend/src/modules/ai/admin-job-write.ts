import { Prisma } from '@prisma/client'
import { notifyQueue } from './queue.js'
import type { ResultSource } from './result-source.js'

export const clearedLease = {
  workerId: null,
  leaseHash: null,
  leaseExpiresAt: null,
  frameDigests: Prisma.DbNull,
  scopeEpoch: null,
}
export const clearedAttempt = {
  ...clearedLease,
  errorCode: null,
  completedAt: null,
  progressPercent: null,
  etaAt: null,
  startedAt: null,
}
export const manualJob = { automatic: false, automaticRevoked: false }

export function wakeQueue(queued: number) {
  // WHY: The database has committed; a wakeup is only an optimization.
  if (queued > 0) void notifyQueue().catch(() => undefined)
}

export type MediaFile = ResultSource

export function lockMediaFiles(
  tx: Prisma.TransactionClient,
  { userId, filter, limit }: { userId: string; filter: Prisma.Sql; limit: number },
) {
  // WHY: Lock input rows through the write so deletion/metadata changes cannot race the eligibility check.
  return tx.$queryRaw<MediaFile[]>(Prisma.sql`
    SELECT id, user_id AS userId, provider, connected_account_id AS connectedAccountId,
      provider_file_id AS providerFileId, checksum, size_bytes AS sizeBytes, mime_type AS mimeType, compressedVersion
    FROM files WHERE user_id = ${userId} AND status = 'active' AND deleted_at IS NULL AND provider = 's3' AND pending_sha256 IS NULL
      AND (mime_type LIKE 'image/%' OR mime_type LIKE 'video/%') ${filter}
    ORDER BY id ASC LIMIT ${limit} FOR SHARE
  `)
}
