import { prisma } from '../../config/prisma.js'
import type { File, Prisma } from '@prisma/client'
import { isCurrentSourceCompressed, sourceVersion } from '../media/version.js'
import { verificationSourceFence } from '../verification/source-fence.js'
import { authorizeVerification, type PinnedTransferWorker } from '../verification/remote-auth.js'
import type { VerifiedType } from '../verification/verified-type.js'
import type { pinVerificationSource } from '../verification/direct-s3.js'
import { datedPinParts, isStrongEtagValue, sameValidatorGeneration } from '../s3/source-condition.js'

type Generation = Awaited<ReturnType<typeof pinVerificationSource>>['generation']
type Proof = { digest: string; pinned: PinnedTransferWorker; detectedType?: VerifiedType; generation: Generation }
const maxMimeLength = 191
const secondMs = 1000

function validChecksum(file: File) {
  const checksum = file.checksum ?? ''
  if (isStrongEtagValue(checksum)) return true
  /* WHY: A file published while the gateway had already lost the ETag stores
   * the dated pin as its checksum; it still admits dated re-verification. */
  const dated = datedPinParts(checksum)
  return dated !== null && dated.modifiedMs > 0 && dated.modifiedMs % secondMs === 0 &&
    dated.digest === file.contentSha256
}

function validPublication(file: File) {
  return file.provider === 's3' && file.pendingSha256 === null && isCurrentSourceCompressed(file) &&
    /^[a-f0-9]{64}$/.test(file.contentSha256 ?? '') && validChecksum(file)
}

function publication(file: File): Prisma.CompressionJobWhereInput {
  return { userId: file.userId, fileId: file.id, status: 'completed', objectId: file.providerFileId,
    sha256: file.contentSha256, outputBytes: file.sizeBytes, outputMime: file.mimeType }
}

async function publicationGeneration(file: File) {
  const row = await prisma.compressionJob.findFirst({ where: publication(file),
    select: { outputEtag: true, outputModifiedAt: true } })
  if (row === null || row.outputEtag === null || row.outputEtag === '') return null
  return sameValidatorGeneration({ first: file.checksum ?? '', second: row.outputEtag,
    digest: file.contentSha256 }) ? row : null
}

function current(file: File): Prisma.FileWhereInput {
  return { ...verificationSourceFence(file), compressedVersion: file.compressedVersion, storageMimeType: file.storageMimeType,
    verifyAfter: file.verifyAfter, updatedAt: file.updatedAt }
}

// WHY: A changed MIME label or lost validator cannot authorize a ranged read.
// WHY: A pinned worker must attest the complete immutable published object first.
export async function requestPublicationCheck(file: File, etag: string) {
  if (file.verifyAfter !== null || !validPublication(file)) return
  const published = await publicationGeneration(file)
  if (!published || !(etag === '""' || etag === file.checksum || etag === published.outputEtag)) return
  await prisma.file.updateMany({ where: current(file), data: { verifyAfter: new Date(), updatedAt: file.updatedAt } })
}

function validMimeLabel(label: string) {
  if (label === '') return true
  const type = label.split(';', 1)[0]
  return label.length <= maxMimeLength && /^[ -~]+$/.test(label) && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type)
}

function strongStoredValidator(file: File, published: { outputEtag: string | null } | null) {
  if (isStrongEtagValue(file.checksum)) return file.checksum
  if (published === null || published.outputEtag === null || published.outputEtag === '') return null
  return isStrongEtagValue(published.outputEtag) ? published.outputEtag : null
}

async function generationBinds(file: File, { generation }: Proof) {
  if (generation.etag === '""' || generation.etag === file.checksum) return true
  /* WHY: A strong generation ETag must match the strong validator recorded
   * for this publication (on the file, or on the job row when the file
   * checksum holds the dated pin). With no stored strong validator, the
   * worker's digest proof over the whole object is the binding. */
  const published = await publicationGeneration(file)
  const storedStrong = strongStoredValidator(file, published)
  return storedStrong !== null ? generation.etag === storedStrong : isStrongEtagValue(generation.etag)
}

async function verifiedLabel(file: File, proof: Proof) {
  if (!validPublication(file) || file.contentSha256 !== proof.digest || proof.detectedType !== file.mimeType) return false
  if (!await generationBinds(file, proof)) return false
  return validMimeLabel(proof.generation.mime ?? '')
}

async function retryMissingFrames(tx: Prisma.TransactionClient, file: File) {
  const version = sourceVersion(file)
  const now = new Date()
  await tx.mediaJob.updateMany({ where: { fileId: file.id, userId: file.userId, sourceVersion: version,
    task: { in: ['image.thumbnail', 'video.thumbnail'] }, status: 'failed', errorCode: { in: ['INPUT_UNAVAILABLE', 'LEASE_EXPIRED'] },
    leaseHash: null, leaseExpiresAt: null, outputKey: null, outputBytes: null },
    data: { status: 'queued', attempt: 0, availableAt: now, queuedAt: now, workerId: null, errorCode: null, sourceEtag: null,
      progressPercent: null, etaAt: null, startedAt: null, processingFinishedAt: null, completedAt: null } })
  await tx.thumbnailOverride.updateMany({ where: { fileId: file.id, requestSource: version, requestId: { not: null },
    requestTimestampMs: { not: null }, requestStatus: 'failed', claimToken: null, claimExpiresAt: null },
    data: { requestStatus: 'queued', attempts: 0, availableAt: now } })
}

async function refreshDate(tx: Prisma.TransactionClient, { file, generation }: { file: File; generation: Generation }) {
  const where = publication(file)
  const row = await tx.compressionJob.findFirst({ where, select: { id: true, outputModifiedAt: true, updatedAt: true } })
  if (!row) throw new Error('Publication changed')
  const { modifiedMs, etag } = generation
  if (etag !== '""' || modifiedMs === undefined || row.outputModifiedAt?.getTime() === modifiedMs) return false
  const changed = await tx.compressionJob.updateMany({ where: { ...where, ...row },
    data: { outputModifiedAt: new Date(modifiedMs), updatedAt: row.updatedAt } })
  if (changed.count !== 1) throw new Error('Publication changed')
  return true
}

export async function acceptPublicationCheck(file: File, proof: Proof) {
  const accepted = await verifiedLabel(file, proof)
  const label = proof.generation.mime ?? ''
  const storageMimeType = label === '' || label === file.mimeType ? null : label
  return await prisma.$transaction(async tx => {
    if (!await authorizeVerification(tx, { pinned: proof.pinned, ownerId: file.userId })) return false
    if (file.verifyAfter === null || file.verifyAfter.getTime() <= Date.now()) return false
    const updated = await tx.file.updateMany({ where: current(file), data: {
      verifyAfter: null, updatedAt: file.updatedAt, ...(accepted && { storageMimeType }),
    } })
    if (!updated.count) return false
    if (!accepted) return true
    const refresh = await refreshDate(tx, { file, generation: proof.generation })
    if (refresh || storageMimeType !== file.storageMimeType) await retryMissingFrames(tx, file)
    return true
  })
}
