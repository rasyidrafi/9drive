import type { File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { recoveryObjectKey } from '../recovery/direct-key.js'
import { recoveryPublication } from '../recovery/publication.js'
import { sourceVersion } from '../media/version.js'
import { includeFile, type Job } from '../compression/provider.js'
import { validationFingerprint } from '../compression/worker-proof.js'
import { authorizeRecoveryPublication, type PinnedRecoveryWorker } from '../recovery/remote-auth.js'
import { recoverySourceFence } from '../recovery/source-fence.js'
import type { pinVerificationSource } from '../recovery/direct-s3.js'

type Generation = Awaited<ReturnType<typeof pinVerificationSource>>['generation']
type Check = {
  file: File; deadline: Date; key: string; bytes: bigint; digest: string; mime: string; etag: string; version: string | null
  save: (tx: Prisma.TransactionClient, result: { date: Date | null; retry: Date | null }) => Promise<{ count: number }>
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
  const claim = await prisma.compressionJob.updateMany({ where: { ...where, file: recoverySourceFence(file) },
    data: { outputVerifyAfter: valid ? deadline : null, updatedAt: job.updatedAt } })
  if (!valid || !claim.count) return
  return { ...valid, deadline,
    save: (tx, { date, retry }) => tx.compressionJob.updateMany({
      where: { ...where, outputVerifyAfter: deadline, updatedAt: job.updatedAt },
      data: { outputVerifyAfter: retry, outputModifiedAt: date, updatedAt: job.updatedAt },
    }) }
}

function thumbnailKey(key: string, digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) return false
  const prefix = key.slice(0, key.lastIndexOf('/') + 1)
  if (/^\.9drive-private\/thumb\/[a-f0-9-]{36}\/[a-f0-9]{64}\/$/.test(prefix)) return key === `${prefix}${digest}.webp`
  return /^\.9drive-private\/processing\/[a-f0-9-]{36}\/(thumbnail|poster)\.webp\/$/.test(prefix) && key === `${prefix}${digest}`
}

async function artifactMime(file: File, { key, digest, bytes }: { key: string; digest: string; bytes: bigint }) {
  if (thumbnailKey(key, digest)) return 'image/webp'
  if (!key.startsWith('.9drive-private/recovery-v1/')) return
  const artifactKey = key.split('/').at(-1)
  if (artifactKey === undefined || !/^[a-f0-9]{64}$/.test(artifactKey) || recoveryObjectKey(file, artifactKey) !== key) return
  const row = await prisma.mediaRecoveryJob.findFirst({ where: { userId: file.userId, fileId: file.id,
    status: 'READY', sourceVersion: sourceVersion(file), sourceSha256: file.contentSha256, sourceBytes: file.sizeBytes,
    artifactKey, outputDigest: digest, outputBytes: bytes } })
  return row ? recoveryPublication(row)?.outputMime : undefined
}

async function privateOutput(userId: string, deadline: Date): Promise<Check | undefined> {
  const row = await prisma.privateArtifact.findFirst({ where: { userId, verifyAfter: { lte: new Date() },
    verifiedEtag: { not: null }, verifiedModifiedAt: null, deleteAfter: null }, orderBy: { verifyAfter: 'asc' } })
  if (!row) return
  const { fileId, accountId, objectKey: key, digest, bytes, verifiedEtag: etag, verifiedVersion: version } = row
  const file = await prisma.file.findFirst({ where: { ...active(userId), id: fileId, connectedAccountId: accountId } })
  const where = { id: row.id, userId, fileId, accountId, objectKey: key, digest, bytes,
    verifiedEtag: etag, verifiedVersion: version, verifiedModifiedAt: null, deleteAfter: null }
  const mime = file && key !== file.providerFileId ? await artifactMime(file, { key, digest, bytes }) : undefined
  const valid = file !== null && nonempty(etag) && mime !== undefined
  const claim = await prisma.privateArtifact.updateMany({ where: { ...where, verifyAfter: row.verifyAfter },
    data: { verifyAfter: valid ? deadline : null } })
  if (!valid || !claim.count) return
  return { file, deadline, key, bytes, mime, digest, etag, version,
    save: (tx, { date, retry }) => tx.privateArtifact.updateMany({ where: { ...where, verifyAfter: deadline },
      data: { verifyAfter: retry, verifiedModifiedAt: date } }) }
}

// WHY: A migration cannot reconstruct an older S3 timestamp from database times.
// WHY: Read the exact committed key on the trusted worker, never on the coordinator.
export async function claimOutputCheck(userId: string, deadline: Date) {
  return await derivative(userId, deadline) ?? await privateOutput(userId, deadline)
}

export async function deferOutputCheck(check: Check, after: Date | null) {
  await check.save(prisma, { date: null, retry: after })
}

export async function finishOutputCheck(check: Check, proof: { pinned: PinnedRecoveryWorker; digest: string; generation: Generation }) {
  const { file, deadline } = check
  const { modifiedMs, mime, etag, version } = proof.generation
  const match = proof.digest === check.digest && mime === check.mime && (etag === '""' || etag === check.etag) &&
    version === check.version && modifiedMs !== undefined && modifiedMs > 0
  return await prisma.$transaction(async tx => {
    if (!await authorizeRecoveryPublication(tx, { pinned: proof.pinned, ownerId: file.userId })) return false
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} AND user_id = ${file.userId} FOR UPDATE`
    if (deadline.getTime() <= Date.now() || !await tx.file.count({ where: recoverySourceFence(file) })) return false
    const saved = await check.save(tx, { date: match ? new Date(modifiedMs) : null, retry: null })
    return saved.count === 1
  })
}
