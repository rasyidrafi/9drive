import type { Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { batchFileSchema } from './file-route-batch.js'
import { DirectStorageUnsupported } from '../s3/direct-requirements.js'
import { signArtifactGet } from '../s3/direct-artifact.js'
import { archiveArtifact, archiveSources, destination, enqueueArchive, unavailable } from '../archive/metadata.js'

const request = z.union([batchFileSchema.strict(), z.strictObject({ archiveId: z.uuid() })])

export async function downloadBatchFiles(req: AuthRequest, res: Response) {
  const body = request.parse(req.body)
  const userId = authenticatedUser(req).id
  const job = 'fileIds' in body ? await enqueueArchive(userId, body.fileIds) :
    await prisma.archiveJob.findFirst({ where: { id: body.archiveId, userId, expiresAt: { gt: new Date() } } })
  if (!job) unavailable()
  if (job.status === 'unsupported') throw new DirectStorageUnsupported()
  res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer')
  const state = { archiveId: job.id, status: job.status }
  if (job.status !== 'ready') return res.json(state)
  const file = destination(job, await archiveSources(job))
  if (job.verifiedEtag === null || job.verifiedEtag === '') unavailable()
  const url = await signArtifactGet(file, { ...archiveArtifact(job), expiresAt: job.expiresAt,
    archiveGeneration: { etag: job.verifiedEtag, version: job.verifiedVersion, modifiedAt: job.verifiedModifiedAt } })
  await archiveSources(job)
  if (job.expiresAt <= new Date()) unavailable()
  return res.json({ ...state, url })
}
