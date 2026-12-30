import type { Prisma } from '@prisma/client'
import { conflict, inspectVersion, type ObjectInfo, type Source } from '../compression/provider.js'
import { reconcile } from '../compression/object-journal.js'
import { artifactWriteGraceMs } from '../s3/private-artifacts.js'
import { sameValidatorGeneration } from '../s3/source-condition.js'
import { workerTransaction } from '../workers/runtime.js'

async function queueOriginal(tx: Prisma.TransactionClient, { file, info }: { file: Source; info: ObjectInfo | null }) {
  if (!info) return
  const { userId, connectedAccountId: accountId, providerFileId: objectId } = file
  const existing = await tx.compressionObject.findUnique({ where: { accountId_objectId: { accountId, objectId } } })
  if (existing) {
    if (existing.userId !== userId || existing.bytes !== info.size ||
        !sameValidatorGeneration({ first: existing.etag ?? '', second: info.etag, digest: file.contentSha256 })) conflict()
    return
  }
  const referenced = await tx.file.findFirst({ where: { connectedAccountId: accountId, providerFileId: objectId,
    id: { not: file.id } }, select: { id: true } })
  if (referenced) return
  await tx.compressionObject.create({ data: { accountId, userId, jobId: file.id, objectId, bytes: info.size,
    etag: info.etag, state: 'discard' } })
}

async function queueDependents(tx: Prisma.TransactionClient, file: Source) {
  const { userId, connectedAccountId: accountId, id: fileId } = file
  const jobs = await tx.compressionJob.findMany({ where: { userId, fileId }, select: { id: true } })
  const now = new Date()
  if (jobs.length) await tx.compressionObject.updateMany({
    where: { accountId, userId, jobId: { in: jobs.map(job => job.id) } },
    data: { state: 'discard', nextCheck: now },
  })
  await tx.privateArtifact.updateMany({ where: { accountId, userId, fileId, deleteAfter: null },
    data: { deleteAfter: new Date(now.getTime() + artifactWriteGraceMs) } })
  await tx.archiveJob.updateMany({ where: { userId, expiresAt: { gt: now }, sources: { array_contains: [{ id: fileId }] } },
    data: { expiresAt: now } })
}

function validateOriginal(file: Source, info: ObjectInfo | null) {
  if (!info) return
  const { sizeBytes, checksum } = file
  if (info.size !== sizeBytes) conflict()
  /* WHY: The stored checksum and a fresh HEAD pin may use different validator
   * representations (dated pin vs strong ETag) of the same generation. */
  if (checksum !== null && checksum !== '' && checksum !== info.checksum && checksum !== info.etag &&
      !sameValidatorGeneration({ first: checksum, second: info.etag, digest: file.contentSha256 })) conflict()
}

export async function permanentlyDeleteS3(file: Source) {
  const { id, userId, connectedAccountId, providerFileId, sizeBytes, checksum, deletedAt } = file
  if (file.provider !== 's3' || file.status !== 'deleted' || !deletedAt) conflict()
  const info = await inspectVersion(file, { id: providerFileId, etag: null, size: sizeBytes, sha256: file.contentSha256 })
  validateOriginal(file, info)
  const original = await workerTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${id} AND user_id = ${userId} FOR UPDATE`
    const where = { id, userId, provider: 's3', status: 'deleted', deletedAt, updatedAt: file.updatedAt,
      connectedAccountId, providerFileId, sizeBytes, checksum, connectedAccount: { userId, status: 'connected', provider: 's3' } }
    if (!await tx.file.findFirst({ where, select: { id: true } })) conflict()
    await queueOriginal(tx, { file, info })
    await queueDependents(tx, file)
    if (!(await tx.file.deleteMany({ where })).count) conflict()
    return await tx.compressionObject.findFirst({ where: { accountId: connectedAccountId,
      objectId: providerFileId, userId, state: 'discard' } })
  })
  // WHY: The committed discard record survives transient errors and process restarts.
  if (original) await reconcile(original).catch(() => console.warn('[storage] Original deletion deferred.'))
}
