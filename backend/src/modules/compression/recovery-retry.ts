import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { maxImageInputBytes, maxVideoBytes } from './policy.js'
import { reopenConfirmedJob } from './queue.js'

export const repairableFailures = ['RECOVERY_FAILED', 'RESOURCE_LIMIT_EXCEEDED', 'NORMALIZATION_FAILED',
  'INVALID_CONTAINER', 'DECODE_FAILED', 'INPUT_SIZE', 'UNSUPPORTED_FORMAT']

export function candidates(cutoff: Date) {
  return {
    status: 'skipped', leaseHash: null, validationLeaseHash: null, objectId: null,
    errorCode: { in: repairableFailures }, updatedAt: { lt: cutoff },
    OR: [
      { task: 'video.compress', originalBytes: { lte: maxVideoBytes } },
      { task: 'image.compress', originalBytes: { lte: maxImageInputBytes } },
    ],
    file: { status: 'active', provider: 's3', deletedAt: null, contentSha256: { not: null }, pendingSha256: null,
      connectedAccount: { status: 'connected', provider: 's3' }, user: { status: 'active' } },
  } satisfies Prisma.CompressionJobWhereInput
}

export async function retryBeforeUpgrade(id: string, cutoff: Date) {
  const job = await prisma.compressionJob.findFirst({ where: { ...candidates(cutoff), id },
    select: { id: true, updatedAt: true, userId: true, fileId: true, sourceVersion: true, errorCode: true, mode: true } })
  if (!job) return false
  return await reopenConfirmedJob(job)
}
