import { prisma } from '../../config/prisma.js'
import { mediaSourceSelect, sourceVersion } from '../media/version.js'

const retentionPage = 64

export async function retireSupersededPublications(afterId: string | undefined, ownerId?: string): Promise<string | undefined> {
  const jobs = await prisma.mediaRecoveryJob.findMany({
    where: { status: 'READY', artifactKey: { not: null }, ...(ownerId === undefined ? {} : { userId: ownerId }), ...(afterId === undefined ? {} : { id: { gt: afterId } }) },
    orderBy: { id: 'asc' }, take: retentionPage,
    select: { id: true, sourceVersion: true, sourceSha256: true, artifactKey: true,
      file: { select: { ...mediaSourceSelect, contentSha256: true, pendingSha256: true } } },
  })
  for (const { id, sourceVersion: originalVersion, sourceSha256, artifactKey, file } of jobs) {
    if (sourceVersion(file) === originalVersion && (file.pendingSha256 !== null || file.contentSha256 === sourceSha256)) continue
    await prisma.mediaRecoveryJob.updateMany({
      where: { id, ...(ownerId === undefined ? {} : { userId: ownerId }), status: 'READY', sourceVersion: originalVersion, sourceSha256, artifactKey, file },
      data: { status: 'SUPERSEDED', reasonCode: 'SOURCE_CHANGED', artifactKey: null,
        outputDigest: null, outputMime: null, outputBytes: null },
    })
  }
  return jobs.length === retentionPage ? jobs.at(-1)?.id : undefined
}
