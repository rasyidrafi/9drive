import { repairableFailures } from '../compression/recovery-retry.js'
import type { CompressionJob, File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { sourceVersion } from '../media/version.js'
import { eligibleRecoverySource, enqueueRecoveryInTransaction, recoveryEnabled, RECOVERY_BACKFILL_PRIORITY, RECOVERY_POLICY_VERSION } from './job.js'

const MAX_BACKFILL_PAGE = 100

type Failure = Pick<CompressionJob, 'id' | 'fileId' | 'userId' | 'sourceVersion'>

async function enrollVerification(tx: Prisma.TransactionClient, file: File): Promise<void> {
  if (!eligibleRecoverySource(file)) return
  if (file.contentSha256 !== null && /^[a-f0-9]{64}$/i.test(file.contentSha256) && file.pendingSha256 === null) return
  // WHY: Never replace an existing verification claim or postpone verification already in progress.
  if (file.contentSha256 === null && file.verifyAfter !== null) return
  if (file.contentSha256 === null) {
    await tx.file.updateMany({ where: { id: file.id, userId: file.userId, contentSha256: null, verifyAfter: null },
      data: { verifyAfter: new Date() } })
    return
  }
  await tx.mediaRecoveryJob.updateMany({ where: { userId: file.userId, fileId: file.id,
    sourceVersion: sourceVersion(file), policyVersion: RECOVERY_POLICY_VERSION, status: 'WAITING_SOURCE' },
    data: { status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', reasonCode: 'SOURCE_VERIFICATION_UNAVAILABLE', completedAt: new Date() } })
}

async function backfillFailure(job: Failure): Promise<void> {
  await prisma.$transaction(async tx => {
    // WHY: Hold the file row across the source check and registration to fence concurrent replacement.
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${job.fileId} AND user_id = ${job.userId} FOR UPDATE`
    const file = await tx.file.findFirst({ where: { id: job.fileId, userId: job.userId } })
    if (file === null || !eligibleRecoverySource(file) || sourceVersion(file) !== job.sourceVersion) return
    const current = await tx.compressionJob.findFirst({ where: { id: job.id, userId: job.userId,
      fileId: job.fileId, sourceVersion: job.sourceVersion, errorCode: { in: repairableFailures }, status: { in: ['skipped', 'failed'] } }, select: { id: true } })
    if (current === null) return
    await enqueueRecoveryInTransaction(tx, { file, enabled: true, priority: RECOVERY_BACKFILL_PRIORITY })
    await enrollVerification(tx, file)
  })
}

export async function backfillRecoveryFailures(options: { afterId?: string; limit: number; ownerId?: string }): Promise<string | null> {
  if (!recoveryEnabled()) return null
  validateBackfillLimit(options.limit)
  const jobs = await prisma.compressionJob.findMany({
    where: { errorCode: { in: repairableFailures }, status: { in: ['skipped', 'failed'] },
      file: { provider: 's3', status: 'active', deletedAt: null, user: { status: 'active' }, connectedAccount: { status: 'connected' } }, ...(options.ownerId === undefined ? {} : { userId: options.ownerId }), ...(options.afterId !== undefined ? { id: { gt: options.afterId } } : {}) },
    orderBy: { id: 'asc' }, take: options.limit, select: { id: true, fileId: true, userId: true, sourceVersion: true },
  })
  for (const job of jobs) await backfillFailure(job)
  return jobs.length === options.limit ? jobs.at(-1)?.id ?? null : null
}

function validateBackfillLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BACKFILL_PAGE) throw new RangeError('Invalid backfill limit')
}
