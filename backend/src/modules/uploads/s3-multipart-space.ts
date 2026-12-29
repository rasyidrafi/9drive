import { Prisma } from '@prisma/client'
import { compressionHolds } from '../s3/quota-holds.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { freshQuotaTime } from './quota-scan-plan.js'
import { admitUpload, assertUploadAdmission, type UploadAdmission } from './upload-admission.js'

type Space = { accountId: string; quota: bigint | null; size: bigint }

export function s3SpaceHolds(): Prisma.UploadSessionWhereInput {
  return { status: { in: ['s3_multipart', 's3_busy'] } }
}

// DESIGN: Keep durable holds separate from periodic bucket accounting; lock the storage row for admissions.
export async function reserveSpace<T>(
  { accountId, quota, size, admission }: Space & { admission?: UploadAdmission },
  write: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  if (quota === null) return admission ? await admitUpload(admission, write) : await write(prisma)
  return await prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<
        { totalBytes: bigint | null; availableBytes: bigint | null; lastSyncedAt: Date | null }[]
      >`
      SELECT total_bytes AS totalBytes, available_bytes AS availableBytes, last_synced_at AS lastSyncedAt FROM storage_accounts
      WHERE connected_account_id = ${accountId} FOR UPDATE
    `
      // WHY: Publication also takes the storage lock before touching the user via the file FK.
      if (admission) await assertUploadAdmission(tx, admission)
      const held = await tx.uploadSession.aggregate({
        where: { targetConnectedAccountId: accountId, ...s3SpaceHolds() },
        _sum: { sizeBytes: true },
      })
      const compression = await tx.compressionObject.aggregate({
        where: { accountId, ...compressionHolds() },
        _sum: { bytes: true },
      })
      const storage = rows.at(0)
      if (
        storage === undefined ||
        storage.totalBytes !== quota ||
        !freshQuotaTime(storage.lastSyncedAt) ||
        storage.availableBytes === null ||
        storage.availableBytes > quota ||
        storage.availableBytes -
          (held._sum.sizeBytes ?? BigInt(0)) -
          (compression._sum.bytes ?? BigInt(0)) <
          size
      ) {
        throw new HttpError(
          HTTP.BAD_REQUEST,
          'NO_ACCOUNT_WITH_ENOUGH_SPACE',
          'Not enough storage space.',
        )
      }
      return await write(tx)
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  )
}

export async function recordUsage(tx: Prisma.TransactionClient, { accountId, quota, size }: Space) {
  await tx.storageAccount.updateMany({
    where: { connectedAccountId: accountId, totalBytes: quota },
    data: {
      usedBytes: { increment: size },
      ...(quota !== null ? { availableBytes: { decrement: size } } : {}),
    },
  })
}
