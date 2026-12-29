import { DeleteObjectCommand, HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import type { ArchiveJob } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { isNotFound } from '../compression/s3-object.js'
import { requireStorageEtag } from '../s3/direct-requirements.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { archiveArtifact } from './metadata.js'

const batchSize = 8
const downloadGraceMs = 120_000
const retryMs = 300_000

function matchesArchive(job: ArchiveJob, head: HeadObjectCommandOutput) {
  const { bytes, digest, mime } = archiveArtifact(job)
  if (head.ContentLength !== bytes || head.ContentType !== mime ||
      (head.ContentEncoding !== undefined && head.ContentEncoding !== 'identity')) return false
  if (head.ChecksumSHA256 !== undefined && head.ChecksumSHA256 !== Buffer.from(digest, 'hex').toString('base64')) return false
  // WHY: An interrupted publication without a verified generation needs an independent checksum before deletion.
  if (job.verifiedEtag === null) return head.ChecksumSHA256 !== undefined
  return job.verifiedEtag === head.ETag && job.verifiedVersion === (head.VersionId ?? null)
}

async function deleteArchive(job: ArchiveJob, signal: AbortSignal) {
  const config = await getS3ConfigForAccount(job.accountId, job.userId)
  const store = acquireS3Client(config)
  const options = { abortSignal: signal }
  try {
    const target = { Bucket: config.bucket, Key: archiveArtifact(job).key, VersionId: job.verifiedVersion ?? undefined }
    const head = await store.client.send(new HeadObjectCommand({ ...target, ChecksumMode: 'ENABLED' }), options)
    if (!matchesArchive(job, head)) throw new Error('Archive generation unavailable')
    await store.client.send(new DeleteObjectCommand({ ...target, VersionId: head.VersionId, IfMatch: requireStorageEtag(head.ETag) }), options)
  } catch (error) {
    if (!isNotFound(error)) throw error
  } finally { store.release() }
}

export async function expireArchives(userId: string, signal: AbortSignal) {
  const expiresAt = { lt: new Date(Date.now() - downloadGraceMs) }
  const availableAt = { lte: new Date() }
  const jobs = await prisma.archiveJob.findMany({ where: { userId, expiresAt, availableAt }, take: batchSize, orderBy: { expiresAt: 'asc' } })
  for (const job of jobs) {
    signal.throwIfAborted()
    const where = { userId, id: job.id, accountId: job.accountId, expiresAt, digest: job.digest,
      outputBytes: job.outputBytes, verifiedEtag: job.verifiedEtag, verifiedVersion: job.verifiedVersion }
    try {
      if (job.digest !== null) await deleteArchive(job, signal)
      await prisma.archiveJob.deleteMany({ where })
    } catch {
      signal.throwIfAborted()
      await prisma.archiveJob.updateMany({ where, data: { availableAt: new Date(Date.now() + retryMs) } })
      console.error('Archive cleanup deferred')
    }
  }
}
