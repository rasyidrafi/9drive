import { Prisma } from '@prisma/client'
import { notifyQueue } from './queue.js'

export const clearedLease = {
  workerId: null,
  leaseHash: null,
  leaseExpiresAt: null,
  frameDigests: Prisma.DbNull,
}
export const clearedResult = {
  ...clearedLease,
  errorCode: null,
  completedAt: null,
  result: Prisma.DbNull,
}
export const manualJob = { automatic: false, automaticRevoked: false }

export function wakeQueue(queued: number) {
  // WHY: The database has committed; a wakeup is only an optimization.
  if (queued > 0) void notifyQueue().catch(() => undefined)
}

export type MediaFile = { id: string; mimeType: string }

export function lockMediaFiles(
  tx: Prisma.TransactionClient,
  { userId, filter, limit }: { userId: string; filter: Prisma.Sql; limit: number },
) {
  // WHY: Lock input rows through the write so deletion/metadata changes cannot race the eligibility check.
  return tx.$queryRaw<MediaFile[]>(Prisma.sql`
    SELECT id, mime_type AS mimeType FROM files
    WHERE user_id = ${userId} AND status = 'active' AND (mime_type LIKE 'image/%' OR mime_type LIKE 'video/%') ${filter}
    ORDER BY id ASC LIMIT ${limit} FOR SHARE
  `)
}
