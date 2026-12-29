import type { Prisma } from '@prisma/client'

// WHY: Older synced objects may have no digest. Do not overwrite a worker's active claim or retry deadline.
export async function requestVerification(tx: Prisma.TransactionClient, { userId, fileIds }: { userId: string; fileIds: string[] }) {
  if (!fileIds.length) return
  await tx.file.updateMany({
    where: { id: { in: fileIds }, userId, provider: 's3', status: 'active', deletedAt: null,
      contentSha256: null, verifyAfter: null },
    data: { verifyAfter: new Date() },
  })
}
