import { DeleteObjectCommand, HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import type { ArchiveJob } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { isNotFound } from '../compression/s3-object.js'
import { requireStorageEtag } from '../s3/direct-requirements.js'
import { sameReadGeneration } from '../s3/source-condition.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { archiveArtifact } from './metadata.js'

const batchSize = 8
const transferGraceMs = 120_000
const cleanupTimeoutMs = 30_000
const retryMs = 300_000

function validArchiveHead(job: ArchiveJob, head: HeadObjectCommandOutput) {
  const { bytes, digest, mime } = archiveArtifact(job)
  if (head.ContentLength !== bytes || head.ContentType !== mime ||
      (head.ContentEncoding !== undefined && head.ContentEncoding !== 'identity')) return false
  return head.ChecksumSHA256 === undefined ||
    head.ChecksumSHA256 === Buffer.from(digest, 'hex').toString('base64')
}

function matchesArchive(job: ArchiveJob, head: HeadObjectCommandOutput) {
  if (!validArchiveHead(job, head)) return false
  // WHY: An interrupted publication without a verified generation needs an independent checksum before deletion.
  if (job.verifiedEtag === null) return head.ChecksumSHA256 !== undefined
  const observed = { etag: head.ETag ?? null, version: head.VersionId ?? null, modifiedAt: head.LastModified ?? null }
  return sameReadGeneration(observed, {
    etag: job.verifiedEtag, version: job.verifiedVersion, modifiedAt: job.verifiedModifiedAt,
  })
}

async function deleteArchive(job: ArchiveJob, signal: AbortSignal) {
  const config = await getS3ConfigForAccount(job.accountId, job.userId)
  const store = acquireS3Client(config)
  const options = { abortSignal: signal }
  try {
    const target = { Bucket: config.bucket, Key: archiveArtifact(job).key, VersionId: job.verifiedVersion ?? undefined }
    const head = await store.client.send(new HeadObjectCommand({ ...target, ChecksumMode: 'ENABLED' }), options)
    if (!matchesArchive(job, head)) throw new Error('Archive generation unavailable')
    if (head.ETag !== undefined && head.ETag !== '""') {
      await store.client.send(new DeleteObjectCommand({ ...target, VersionId: head.VersionId, IfMatch: requireStorageEtag(head.ETag) }), options)
    } else if (head.ETag === '""' && head.VersionId === undefined && head.LastModified !== undefined) {
      await store.client.send(new DeleteObjectCommand({ ...target, IfMatchLastModifiedTime: head.LastModified, IfMatchSize: head.ContentLength }), options)
    } else throw new Error('Archive generation unavailable')
  } catch (error) {
    if (!isNotFound(error)) throw error
  } finally { store.release() }
}

export async function expireArchives(userId: string, signal: AbortSignal) {
  const now = new Date()
  const before = new Date(now.getTime() - transferGraceMs)
  // WHY: Source deletion can shorten expiresAt, but cannot revoke a PUT already issued to S3.
  const eligible = { userId, expiresAt: { lt: before }, availableAt: { lte: now },
    OR: [{ leaseUntil: null }, { leaseUntil: { lt: before } }] }
  const jobs = await prisma.archiveJob.findMany({ where: eligible, take: batchSize, orderBy: { expiresAt: 'asc' } })
  for (const job of jobs) {
    signal.throwIfAborted()
    const where = { ...eligible, id: job.id, accountId: job.accountId, leaseUntil: job.leaseUntil,
      availableAt: job.availableAt, digest: job.digest, outputBytes: job.outputBytes,
      verifiedEtag: job.verifiedEtag, verifiedVersion: job.verifiedVersion, verifiedModifiedAt: job.verifiedModifiedAt }
    try {
      if (job.digest !== null) await deleteArchive(job, AbortSignal.any([signal, AbortSignal.timeout(cleanupTimeoutMs)]))
      await prisma.archiveJob.deleteMany({ where })
    } catch {
      signal.throwIfAborted()
      await prisma.archiveJob.updateMany({ where, data: { availableAt: new Date(Date.now() + retryMs) } })
      console.error('Archive cleanup deferred')
    }
  }
}
