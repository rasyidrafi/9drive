import { Prisma, type File } from '@prisma/client'
import { artifactNeedsRepair } from '../s3/direct-artifact.js'
import { recoverySourceFence } from './job.js'
import type { Request, Response } from 'express'
import { recoveryDeliveryEnabled } from '../../config/recovery.js'
import { prisma } from '../../config/prisma.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion } from '../media/version.js'
import { resolvePreview } from '../renditions/session.js'
import { artifactPattern, recoveryPublication, type RecoveryPublication } from './publication.js'

export async function lookupRecoveryPresentation(file: File): Promise<RecoveryPublication | undefined> {
  if (!recoveryDeliveryEnabled() || file.contentSha256 === null || file.contentSha256 === '' || file.pendingSha256 !== null) return undefined
  const job = await prisma.mediaRecoveryJob.findFirst({
    where: {
      userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file), sourceSha256: file.contentSha256,
      status: 'READY', artifactKey: { not: null }, outcome: { in: ['NORMAL', 'REPAIRED', 'PARTIAL'] },
      file: {
        id: file.id, userId: file.userId, provider: file.provider, connectedAccountId: file.connectedAccountId,
        providerFileId: file.providerFileId, checksum: file.checksum, sizeBytes: file.sizeBytes, mimeType: file.mimeType,
        status: 'active', deletedAt: null, pendingSha256: null, contentSha256: file.contentSha256,
        connectedAccount: { status: 'connected' }, user: { status: 'active' },
      },
    },
    orderBy: [{ policyVersion: 'desc' }, { completedAt: 'desc' }],
  })
  return job === null ? undefined : recoveryPublication(job)
}

function samePublication(original: RecoveryPublication, current: RecoveryPublication | undefined) {
  return current !== undefined && current.artifactKey === original.artifactKey && current.outputDigest === original.outputDigest &&
    current.outputBytes === original.outputBytes && current.outputMime === original.outputMime && current.outcome === original.outcome &&
    current.coverage?.frames === original.coverage?.frames
}

async function regeneratePresentation(file: File, presentation: RecoveryPublication) {
  await prisma.mediaRecoveryJob.updateMany({ where: {
    userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file), sourceSha256: file.contentSha256,
    status: 'READY', artifactKey: presentation.artifactKey, outputDigest: presentation.outputDigest,
    outputBytes: presentation.outputBytes, outcome: presentation.outcome, file: recoverySourceFence(file),
  }, data: {
    status: 'QUEUED', stage: null, outcome: null, reasonCode: null, artifactKey: null,
    ...(presentation.outcome !== 'NORMAL' && { previewRestricted: true }),
    outputMime: null, outputBytes: null, outputDigest: null, sourceGeneration: null,
    detectedKind: null, detectedFormat: null, detectedMimeType: null, leaseToken: null, leaseExpiresAt: null,
    attempt: 0, availableAt: new Date(), completedAt: null, evidenceSummary: Prisma.DbNull, coverageSummary: Prisma.DbNull,
    progressBytes: null, progressTotalBytes: null, progressUnits: null, progressTotalUnits: null,
  } })
}

async function deliveryTarget(file: File, { presentation, method }: { presentation: RecoveryPublication; method: string }) {
  const { signRecoveryDownload, verifyRecoveryDownload } = await import('./direct-s3.js')
  try {
    if (method === 'GET') return await signRecoveryDownload(file, presentation)
    await verifyRecoveryDownload(file, presentation)
    return null
  } catch (error) {
    if (!artifactNeedsRepair(error)) throw error
    await regeneratePresentation(file, presentation)
    return undefined
  }
}

const temporaryRedirect = 307

export async function deliverRecovery(req: Request, res: Response) {
  res.set('Cache-Control', 'private, no-store').set('X-Content-Type-Options', 'nosniff').set('Referrer-Policy', 'no-referrer')
  const token = String(req.params.token)
  const artifactKey = String(req.params.artifactKey)
  if (!artifactPattern.test(artifactKey)) return res.status(HTTP.NOT_FOUND).end()
  const file = await resolvePreview(token)
  const presentation = await lookupRecoveryPresentation(file)
  if (presentation?.artifactKey !== artifactKey) return res.status(HTTP.NOT_FOUND).end()
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(HTTP.NOT_FOUND).end()
  const url = await deliveryTarget(file, { presentation, method: req.method })
  if (url === undefined) return res.status(HTTP.NOT_FOUND).end()
  const current = await lookupRecoveryPresentation(await resolvePreview(token))
  if (!samePublication(presentation, current)) return res.status(HTTP.NOT_FOUND).end()
  if (res.destroyed) return
  if (url === null) return res.status(HTTP.OK).set('Content-Type', presentation.outputMime)
    .set('Content-Length', String(presentation.outputBytes)).set('Accept-Ranges', 'bytes').end()
  return res.status(temporaryRedirect).set('Location', url).end()
}
