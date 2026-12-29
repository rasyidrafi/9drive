import type { File } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { type MediaSource, sourceVersion } from '../media/version.js'
import { recoveryDeliveryEnabled } from '../../config/recovery.js'
import { recoveryPublication } from '../recovery/publication.js'

export type PresentationSource = MediaSource & Pick<File, 'status' | 'deletedAt' | 'pendingSha256' | 'contentSha256'>
export type OwnerPresentation = {
  mimeType: string
  outcome: 'NORMAL' | 'REPAIRED' | 'PARTIAL'
  version: string
}
const batchSize = 200
const maxPoliciesPerFile = 8

// WHY: Listing hints are not authorization; delivery independently rechecks source and session.
export async function ownerPresentations(
  userId: string,
  files: PresentationSource[],
): Promise<Map<string, OwnerPresentation>> {
  const result = new Map<string, OwnerPresentation>()
  if (!recoveryDeliveryEnabled()) return result
  const eligible = files.filter(
    (file) =>
      file.userId === userId &&
      file.status === 'active' &&
      file.deletedAt === null &&
      file.pendingSha256 === null &&
      file.contentSha256 !== null && file.contentSha256 !== '',
  )
  for (let start = 0; start < eligible.length; start += batchSize) {
    const batch = eligible.slice(start, start + batchSize)
    const byId = new Map(batch.map((file) => [file.id, file]))
    const jobs = await prisma.mediaRecoveryJob.findMany({
      where: {
        userId,
        status: 'READY',
        OR: batch.map((file) => ({
          fileId: file.id,
          sourceVersion: sourceVersion(file),
          sourceSha256: file.contentSha256,
          file: {
            id: file.id,
            userId,
            provider: file.provider,
            connectedAccountId: file.connectedAccountId,
            providerFileId: file.providerFileId,
            checksum: file.checksum,
            sizeBytes: file.sizeBytes,
            mimeType: file.mimeType,
            contentSha256: file.contentSha256,
          },
        })),
        outcome: { in: ['NORMAL', 'REPAIRED', 'PARTIAL'] },
        file: {
          userId,
          status: 'active',
          deletedAt: null,
          pendingSha256: null,
          user: { status: 'active' },
          connectedAccount: { status: 'connected' },
        },
      },
      orderBy: [{ policyVersion: 'desc' }, { completedAt: 'desc' }],
      select: {
        userId: true,
        fileId: true,
        sourceVersion: true,
        sourceSha256: true,
        artifactKey: true,
        outputDigest: true,
        outputMime: true,
        outputBytes: true,
        outcome: true,
        coverageSummary: true,
      },
      take: batch.length * maxPoliciesPerFile,
    })
    for (const job of jobs) {
      const file = byId.get(job.fileId)
      if (
        !file ||
        result.has(file.id) ||
        job.userId !== userId ||
        job.sourceVersion !== sourceVersion(file) ||
        job.sourceSha256 !== file.contentSha256
      ) continue
      const publication = recoveryPublication(job)
      if (publication === undefined) continue
      result.set(file.id, {
        mimeType: publication.outputMime,
        outcome: publication.outcome,
        version: publication.artifactKey,
      })
    }
  }
  return result
}
