import { thumbnailKey } from './artifact.js'
import { recordCaptureMetadata } from '../files/capture-date.js'
import { recordMediaDimensions } from '../files/media-dimensions.js'
import type { MediaDimensions } from '../media-frames/dimensions.js'
import { signArtifactPut, confirmArtifact, type VerificationTicket } from '../s3/direct-artifact.js'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { maxResultBytes, profileVersion } from './profile.js'
import { checkLease, resetFailures } from './scheduler.js'
import { leaseDigest, type WorkerIdentity } from './types.js'
import { verifyMediaSource } from './input.js'
import { hintReplica } from '../thumbnail-replicas/service.js'

const TX_OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 30_000 }
type Lease = { worker: WorkerIdentity; id: string; lease: string }
type Job = Awaited<ReturnType<typeof checkLease>>

function staleLease(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'MEDIA_LEASE_STALE', 'Media lease is no longer valid.')
}

function samePublication(job: Job, initial: Job): boolean {
  return job.fileId === initial.fileId && job.userId === initial.userId && job.task === initial.task &&
    job.sourceVersion === initial.sourceVersion && job.sourceEtag !== null && job.sourceEtag === initial.sourceEtag && job.profileVersion === profileVersion
}

function validateResult({ bytes, digest }: { bytes: number; digest: string }): void {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > maxResultBytes || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new HttpError(HTTP.BAD_REQUEST, 'MEDIA_INVALID_RESULT', 'Invalid thumbnail result.')
  }
}

async function recheckPublication(initial: Job, access: Lease) {
  const current = await prisma.$transaction(tx => checkLease(tx, access), TX_OPTIONS)
  if (!samePublication(current, initial)) throw staleLease()
  return current
}

export async function publish({ worker, id, lease, action, bytes, digest, verifiedEtag, verifiedLastModified, capture, dimensions }: Lease & {
  action: 'sign' | 'ack'; bytes: number; digest: string; verifiedEtag?: string; verifiedLastModified?: string
  capture?: Parameters<typeof recordCaptureMetadata>[1]; dimensions?: MediaDimensions
}): Promise<{ url: string; headers: Record<string, string> } | VerificationTicket | undefined> {
  validateResult({ bytes, digest })
  const initial = await prisma.$transaction(tx => checkLease(tx, { worker, id, lease }), TX_OPTIONS)
  if (initial.profileVersion !== profileVersion || initial.sourceEtag === null || initial.sourceEtag === '') throw staleLease()
  await verifyMediaSource(initial)
  const key = thumbnailKey({ id: initial.id, lease, digest })
  const artifact = { key, bytes, digest, mime: 'image/webp' }
  const ticket = action === 'sign'
    ? await signArtifactPut(initial.file, { ...artifact, expiresAt: initial.leaseExpiresAt })
    : await confirmArtifact(initial.file, { ...artifact, expiresAt: initial.leaseExpiresAt, verifiedEtag, verifiedLastModified })
  if (ticket) {
    const current = await recheckPublication(initial, { worker, id, lease })
    await verifyMediaSource(current)
    await recheckPublication(initial, { worker, id, lease })
    return ticket
  }
  await verifyMediaSource(initial)
  await prisma.$transaction(async tx => {
    const job = await checkLease(tx, { worker, id, lease })
    if (!samePublication(job, initial)) throw staleLease()
    const updated = await tx.$executeRaw`
      UPDATE media_jobs SET status = 'completed', completedAt = UTC_TIMESTAMP(3), outputKey = ${key}, outputBytes = ${bytes},
        leaseHash = NULL, leaseExpiresAt = NULL, errorCode = NULL, updatedAt = UTC_TIMESTAMP(3)
      WHERE id = ${id} AND fileId = ${job.fileId} AND userId = ${job.userId}
        AND sourceVersion = ${job.sourceVersion} AND sourceEtag = ${job.sourceEtag} AND profileVersion = ${profileVersion} AND status = 'leased'
        AND workerId = ${worker.id} AND leaseHash = ${leaseDigest(lease)} AND leaseExpiresAt > UTC_TIMESTAMP(3)
    `
    if (updated !== 1) throw staleLease()
    await resetFailures(tx, worker)
  }, TX_OPTIONS)
  hintReplica({ userId: initial.userId, kind: 'gallery', id: initial.fileId })
  if (capture) await recordCaptureMetadata(initial.file, capture)
  if (dimensions) await recordMediaDimensions(initial.file, dimensions)
}
