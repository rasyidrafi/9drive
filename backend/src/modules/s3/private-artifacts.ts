import { DeleteObjectCommand, HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import type { Prisma, PrivateArtifact } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { workerTransaction } from '../workers/runtime.js'
import { isNotFound } from '../compression/s3-object.js'
import type { ArtifactSource } from './direct-artifact.js'
import { sameReadGeneration } from './source-condition.js'
import { requireStorageEtag, verifiedEtagSchema } from './direct-requirements.js'
import { requestQuotaRefresh } from './quota-holds.js'
import { fitsManagedQuota, lockManagedQuota } from './managed-quota.js'
import { acquireS3Client, getS3ConfigForAccount } from './s3.service.js'

const batchSize = 32
const retryMs = 120_000
export const artifactWriteGraceMs = 120_000

function stale(): never {
  throw new HttpError(HTTP.CONFLICT, 'ARTIFACT_STALE', 'The source or its storage has changed.')
}

export type ArtifactGeneration = { etag: string; version: string | null; modifiedAt?: Date | null }
type RecordOptions = { key: string; bytes: number; digest: string }

async function ensureArtifactReservation(tx: Prisma.TransactionClient, options: RecordOptions & {
  accountId: string; userId: string; fileId: string; quotaBytes: bigint | null
}) {
  const { accountId, userId, fileId, key, bytes, digest, quotaBytes } = options
  const size = BigInt(bytes)
  const row = await tx.privateArtifact.findUnique({ where: { accountId_objectKey: { accountId, objectKey: key } } })
  if (row) {
    if (row.userId !== userId || row.fileId !== fileId || row.objectKey !== key ||
        row.digest !== digest || row.bytes !== size || row.deleteAfter !== null) stale()
    return
  }
  if (!await fitsManagedQuota(tx, { accountId, size, quotaBytes })) {
    throw new HttpError(HTTP.CONFLICT, 'INSUFFICIENT_STORAGE', 'Not enough temporary storage.')
  }
  await tx.privateArtifact.create({ data: { userId, accountId, fileId, objectKey: key, bytes: size, digest } })
}

// WHY: Register while the source is still locked. A signed PUT can outlive both a lease and its job.
export async function registerArtifact(file: ArtifactSource, options: RecordOptions) {
  const { key } = options
  const { userId, connectedAccountId: accountId, id: fileId, providerFileId } = file
  if (!key.startsWith('.9drive-private/') || key === providerFileId || file.provider !== 's3') stale()
  await workerTransaction(async tx => {
    const quota = await lockManagedQuota(tx, accountId)
    if (!quota) stale()
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${fileId} AND user_id = ${userId} FOR UPDATE`
    const source = await tx.file.findFirst({ where: { id: fileId, userId, connectedAccountId: accountId,
      provider: 's3', providerFileId, status: 'active', deletedAt: null, pendingSha256: null, user: { status: 'active' },
      connectedAccount: { userId, provider: 's3', status: 'connected' } }, select: { id: true } })
    if (!source) stale()
    await ensureArtifactReservation(tx, { ...options, accountId, userId, fileId, ...quota })
  })
}

function artifactIdentity(file: ArtifactSource, artifact: RecordOptions) {
  return { accountId: file.connectedAccountId, objectKey: artifact.key, userId: file.userId, fileId: file.id,
    digest: artifact.digest, bytes: BigInt(artifact.bytes), deleteAfter: null }
}

export async function confirmArtifactGeneration(file: ArtifactSource, artifact: RecordOptions & ArtifactGeneration) {
  const where = artifactIdentity(file, artifact)
  const updated = await prisma.privateArtifact.updateMany({ where: { ...where, verifiedEtag: null }, data: { verifiedEtag: artifact.etag, verifiedVersion: artifact.version, verifiedModifiedAt: artifact.modifiedAt } })
  if (!updated.count) await requireArtifactGeneration(file, artifact)
}

export async function requireArtifactGeneration(file: ArtifactSource, artifact: RecordOptions & ArtifactGeneration) {
  const row = await prisma.privateArtifact.findFirst({ where: artifactIdentity(file, artifact),
    select: { objectKey: true, verifiedEtag: true, verifiedVersion: true, verifiedModifiedAt: true, verifyAfter: true } })
  if (row?.objectKey !== artifact.key) stale()
  // WHY: A legacy output awaiting worker verification must neither be served nor discarded.
  if (artifact.etag === '""' && artifact.version === row.verifiedVersion && row.verifiedModifiedAt === null &&
      row.verifyAfter != null && verifiedEtagSchema.safeParse(row.verifiedEtag).success) {
    throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'ARTIFACT_VERIFYING', 'Storage verification is pending.')
  }
  if (!sameReadGeneration(artifact, {
    etag: row.verifiedEtag, version: row.verifiedVersion, modifiedAt: row.verifiedModifiedAt,
  })) stale()
}

function checkKey(objectKey: string) {
  const segments = objectKey.split('/')
  if (!objectKey.startsWith('.9drive-private/') || segments.includes('.') || segments.includes('..')) stale()
}

function sameGeneration(row: PrivateArtifact, head: HeadObjectCommandOutput) {
  const digest = head.ChecksumSHA256 === undefined ? undefined : Buffer.from(head.ChecksumSHA256, 'base64').toString('hex')
  if (digest !== undefined && digest !== row.digest) return false
  if (row.verifiedEtag === null) return digest !== undefined
  const observed = { etag: head.ETag ?? null, version: head.VersionId ?? null, modifiedAt: head.LastModified ?? null }
  return sameReadGeneration(observed, {
    etag: row.verifiedEtag, version: row.verifiedVersion, modifiedAt: row.verifiedModifiedAt,
  })
}

type AcquiredStore = ReturnType<typeof acquireS3Client>

async function deleteArtifactObject({ store, target, head }: {
  store: AcquiredStore; target: { Bucket: string; Key: string }; head: HeadObjectCommandOutput
}) {
  if (head.ETag !== undefined && head.ETag !== '""') {
    await store.client.send(new DeleteObjectCommand({ ...target, VersionId: head.VersionId, IfMatch: requireStorageEtag(head.ETag) }))
    return
  }
  if (head.ETag === '""' && head.VersionId === undefined && head.LastModified !== undefined) {
    await store.client.send(new DeleteObjectCommand({ ...target, IfMatchLastModifiedTime: head.LastModified, IfMatchSize: head.ContentLength }))
    return
  }
  stale()
}

async function removeArtifact(row: PrivateArtifact) {
  const { userId, accountId, fileId, objectKey } = row
  checkKey(objectKey)
  const referenced = await prisma.file.findFirst({ where: { OR: [{ id: fileId },
    { connectedAccountId: accountId, providerFileId: objectKey }] }, select: { id: true } })
  if (referenced) stale()
  const config = await getS3ConfigForAccount(accountId, userId)
  const store = acquireS3Client(config)
  const target = { Bucket: config.bucket, Key: objectKey }
  try {
    const head = await store.client.send(new HeadObjectCommand({ ...target, ChecksumMode: 'ENABLED' }))
    if (!sameGeneration(row, head) || head.ContentLength !== Number(row.bytes)) stale()
    await deleteArtifactObject({ store, target, head })
  } catch (error) {
    if (!isNotFound(error)) throw error
  } finally { store.release() }
}

export async function cleanPrivateArtifacts() {
  const rows = await prisma.privateArtifact.findMany({ where: { deleteAfter: { lte: new Date() } },
    orderBy: { deleteAfter: 'asc' }, take: batchSize })
  for (const row of rows) {
    const where = { id: row.id, userId: row.userId, accountId: row.accountId, deleteAfter: row.deleteAfter }
    const deleteAfter = new Date(Date.now() + retryMs)
    if (!(await prisma.privateArtifact.updateMany({ where, data: { deleteAfter } })).count) continue
    try {
      await removeArtifact(row)
      await workerTransaction(async tx => {
        if (!(await tx.privateArtifact.deleteMany({ where: { ...where, deleteAfter } })).count) return
        await requestQuotaRefresh(tx, row.accountId)
      })
    } catch {
      console.warn('[storage] Private artifact deletion deferred.')
    }
  }
}
