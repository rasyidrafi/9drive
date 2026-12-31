import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { fitsManagedQuota, lockManagedQuota } from '../s3/managed-quota.js'
import { assertUploadAdmission, type UploadAdmission } from './upload-admission.js'

type Space = { accountId: string; quota: bigint | null; size: bigint }

async function lockOwnerForUploadWrite(tx: Prisma.TransactionClient, userId: string) {
  // WHY: Take the user FK lock before the ledger, as compression publication does.
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR SHARE`
}

export async function reserveSpace<T>(
  { accountId, size, admission }: Omit<Space, 'quota'> & { admission: UploadAdmission },
  write: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return await prisma.$transaction(
    async (tx) => {
      const quota = await lockManagedQuota(tx, accountId)
      if (quota) {
        if (admission.allowDuplicate === true) await lockOwnerForUploadWrite(tx, admission.userId)
        else await assertUploadAdmission(tx, admission)
        if (await fitsManagedQuota(tx, { accountId, size, ...quota })) return await write(tx)
      }
      throw new HttpError(
        HTTP.BAD_REQUEST,
        'NO_ACCOUNT_WITH_ENOUGH_SPACE',
        'Not enough storage space.',
      )
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  )
}

// DESIGN: This updates the displayed audit estimate, not the ledger used for admission.
export async function recordUsage(tx: Prisma.TransactionClient, { accountId, quota, size, userId }: Space & { userId: string }) {
  await tx.storageAccount.updateMany({
    where: { connectedAccountId: accountId, totalBytes: quota },
    data: {
      usedBytes: { increment: size },
      ...(quota !== null ? { availableBytes: { decrement: size } } : {}),
    },
  })
  await lockOwnerForUploadWrite(tx, userId)
}
