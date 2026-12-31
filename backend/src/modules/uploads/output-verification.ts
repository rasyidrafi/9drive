import type { File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { sourceVersion } from '../media/version.js'
import { includeFile, type Job } from '../compression/provider.js'
import { validationFingerprint } from '../compression/worker-proof.js'
import { authorizeVerification, type PinnedTransferWorker } from '../verification/remote-auth.js'
import { verificationSourceFence } from '../verification/source-fence.js'
import type { pinVerificationSource } from '../verification/direct-s3.js'

type Generation = Awaited<ReturnType<typeof pinVerificationSource>>['generation']
type Check = {
  file: File; key: string; bytes: bigint; digest: string; mime: string; etag: string; version: string | null
  save: (tx: Prisma.TransactionClient, result: { deadline: Date; date?: Date | null; retry: Date | null }) => Promise<{ count: number }>
}

function active(userId: string): Prisma.FileWhereInput {
  return { userId, status: 'active', deletedAt: null, provider: 's3', pendingSha256: null,
    connectedAccount: { userId, provider: 's3', status: 'connected' }, user: { status: 'active' } }
}

function nonempty(value: string | null): value is string { return value !== null && value !== '' }

function derivativeTarget(job: Job) {
  const { file, outputEtag: etag, outputBytes: bytes, outputMime: mime, objectId: key, sha256: digest } = job
  if (!nonempty(key) || key === file.providerFileId || !nonempty(digest) || bytes === null ||
      !nonempty(mime) || !nonempty(etag) || job.sourceVersion !== sourceVersion(file) ||
      job.workerProof !== validationFingerprint(job, etag)) return
  return { file, key, bytes, mime, digest, etag, version: null }
}

async function derivative(userId: string, deadline: Date): Promise<Check | undefined> {
  const job = await prisma.compressionJob.findFirst({ where: { userId, status: 'completed', mode: 'derivative',
    outputVerifyAfter: { lte: new Date() }, outputModifiedAt: null, file: active(userId) },
    orderBy: { outputVerifyAfter: 'asc' }, include: includeFile })
  if (!job) return
  const { file, outputEtag: etag, outputBytes: bytes, outputMime: mime, objectId: key, sha256: digest } = job
  const where = { id: job.id, userId, fileId: file.id, status: job.status, sourceVersion: job.sourceVersion,
    mode: job.mode, workerProof: job.workerProof, objectId: key, sha256: digest, outputEtag: etag,
    outputBytes: bytes, outputMime: mime, outputModifiedAt: null, outputVerifyAfter: job.outputVerifyAfter }
  const valid = derivativeTarget(job)
  const claim = await prisma.compressionJob.updateMany({ where: { ...where, file: verificationSourceFence(file) },
    data: { outputVerifyAfter: valid ? deadline : null, updatedAt: job.updatedAt } })
  if (!valid || !claim.count) return
  return { ...valid,
    save: (tx, { deadline, date, retry }) => tx.compressionJob.updateMany({
      where: { ...where, outputVerifyAfter: deadline, updatedAt: job.updatedAt },
      data: { outputVerifyAfter: retry, ...(date !== undefined && { outputModifiedAt: date }), updatedAt: job.updatedAt },
    }) }
}

function thumbnailKey(key: string, digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) return false
  const prefix = key.slice(0, key.lastIndexOf('/') + 1)
  if (/^\.9drive-private\/thumb\/[a-f0-9-]{36}\/[a-f0-9]{64}\/$/.test(prefix)) return key === `${prefix}${digest}.webp`
  return /^\.9drive-private\/processing\/[a-f0-9-]{36}\/(thumbnail|poster)\.webp\/$/.test(prefix) && key === `${prefix}${digest}`
}

async function privateOutput(userId: string, deadline: Date): Promise<Check | undefined> {
  const row = await prisma.privateArtifact.findFirst({ where: { userId, verifyAfter: { lte: new Date() },
    verifiedEtag: { not: null }, verifiedModifiedAt: null, deleteAfter: null }, orderBy: { verifyAfter: 'asc' } })
  if (!row) return
  const { fileId, accountId, objectKey: key, digest, bytes, verifiedEtag: etag, verifiedVersion: version } = row
  const file = await prisma.file.findFirst({ where: { ...active(userId), id: fileId, connectedAccountId: accountId } })
  const where = { id: row.id, userId, fileId, accountId, objectKey: key, digest, bytes,
    verifiedEtag: etag, verifiedVersion: version, verifiedModifiedAt: null, deleteAfter: null }
  const mime = file && key !== file.providerFileId && thumbnailKey(key, digest) ? 'image/webp' : undefined
  const valid = file !== null && nonempty(etag) && mime !== undefined
  const claim = await prisma.privateArtifact.updateMany({ where: { ...where, verifyAfter: row.verifyAfter },
    data: { verifyAfter: valid ? deadline : null } })
  if (!valid || !claim.count) return
  return { file, key, bytes, mime, digest, etag, version,
    save: (tx, { deadline, date, retry }) => tx.privateArtifact.updateMany({ where: { ...where, verifyAfter: deadline },
      data: { verifyAfter: retry, ...(date !== undefined && { verifiedModifiedAt: date }) } }) }
}

// WHY: A migration cannot reconstruct an older S3 timestamp from database times.
// WHY: Read the exact committed key on the trusted worker, never on the coordinator.
export async function claimOutputCheck({ userId, deadline, kind }: { userId: string; deadline: Date; kind: 'derivative' | 'private' }) {
  return await (kind === 'derivative' ? derivative(userId, deadline) : privateOutput(userId, deadline))
}

export async function deferOutputCheck(check: Check, { deadline, retry }: { deadline: Date; retry: Date | null }) {
  await check.save(prisma, { deadline, retry })
}

export async function finishOutputCheck(check: Check, { deadline, proof }: {
  deadline: Date; proof: { pinned: PinnedTransferWorker; digest: string; generation: Generation }
}) {
  const { file } = check
  const { modifiedMs, mime, etag, version } = proof.generation
  const match = proof.digest === check.digest && mime === check.mime && (etag === '""' || etag === check.etag) &&
    version === check.version && modifiedMs !== undefined && modifiedMs > 0
  return await prisma.$transaction(async tx => {
    if (!await authorizeVerification(tx, { pinned: proof.pinned, ownerId: file.userId })) return false
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} AND user_id = ${file.userId} FOR UPDATE`
    if (!await tx.file.count({ where: verificationSourceFence(file) }) || deadline.getTime() <= Date.now()) return false
    const saved = await check.save(tx, { deadline, date: match ? new Date(modifiedMs) : null, retry: null })
    return saved.count === 1
  })
}
