import { DeleteObjectCommand, HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import type { Prisma, PrivateArtifact } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { workerTransaction } from '../workers/runtime.js'
import { isNotFound } from '../compression/s3-object.js'
import type { ArtifactSource } from './direct-artifact.js'
import { type ArtifactAttempt, artifactAttemptForKey } from './private-artifact-attempt.js'
import {
  artifactStorageFingerprint, hasConfiguredPrivateArtifactReclaimEndpoint, privateArtifactReclaimPolicy,
} from './private-artifact-reclaim.js'
import { sameReadGeneration } from './source-condition.js'
import { requireStorageEtag, verifiedEtagSchema } from './direct-requirements.js'
import { requestQuotaRefresh } from './quota-holds.js'
import { fitsManagedQuota, lockManagedQuota } from './managed-quota.js'
import { acquireS3Client, getS3ConfigForAccount } from './s3.service.js'

const batchSize = 32
const retryMs = 120_000
const absenceConfirmMs = 120_000
const cleanupRequestTimeoutMs = 15_000
export const artifactWriteGraceMs = 120_000
const storageFingerprintPattern = /^[0-9a-f]{64}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const processingStatuses = new Set(['completed', 'failed', 'cancelled'])
const mediaStatuses = new Set(['queued', 'completed', 'failed', 'cancelled'])

function stale(): never {
  throw new HttpError(HTTP.CONFLICT, 'ARTIFACT_STALE', 'The source or its storage has changed.')
}

export type ArtifactGeneration = { etag: string; version: string | null; modifiedAt?: Date | null }
type RecordOptions = {
  key: string; bytes: number; digest: string; attempt?: ArtifactAttempt; writeExpiresAt?: Date
  storageFingerprint?: string | null
}

function storageFingerprint(value: unknown): string | null {
  return typeof value === 'string' && storageFingerprintPattern.test(value) ? value : null
}

function attemptRecord(options: RecordOptions) {
  if (options.attempt === undefined) return undefined
  const { attempt, writeExpiresAt } = options
  if (!(writeExpiresAt instanceof Date) || !Number.isFinite(writeExpiresAt.getTime()) || writeExpiresAt.getTime() <= 0) {
    stale()
  }
  const id = attempt.id.toLowerCase()
  if (!uuid.test(id)) stale()
  return { attemptKind: attempt.kind, attemptId: id, writeExpiresAt }
}

function assertReservationMatches(row: PrivateArtifact, options: {
  userId: string; fileId: string; key: string; digest: string; size: bigint
}) {
  if (row.userId !== options.userId || row.fileId !== options.fileId || row.objectKey !== options.key ||
      row.digest !== options.digest || row.bytes !== options.size || row.deleteAfter !== null ||
      row.reclaimClaimedAt !== null || row.abandonedAt !== null) stale()
}

function assertExistingAttemptKind(row: PrivateArtifact, attempt: ReturnType<typeof attemptRecord>): boolean {
  if (attempt === undefined) {
    if (row.attemptKind !== null || row.attemptId !== null || row.writeExpiresAt !== null) stale()
    return false
  }
  if (row.attemptKind === null && row.attemptId === null && row.writeExpiresAt === null) return false
  if (row.attemptKind !== attempt.attemptKind || row.attemptId !== attempt.attemptId) stale()
  return true
}

async function reserveExistingAttempt(tx: Prisma.TransactionClient, { row, attempt, fingerprint, accountId, key }: {
  row: PrivateArtifact; attempt: ReturnType<typeof attemptRecord>; fingerprint: string | null; accountId: string; key: string
}) {
  if (!assertExistingAttemptKind(row, attempt) || attempt === undefined) return
  if (row.storageFingerprint !== null && row.storageFingerprint !== fingerprint) stale()
  if (row.writeExpiresAt !== null && attempt.writeExpiresAt.getTime() <= row.writeExpiresAt.getTime()) return
  const updated = await tx.privateArtifact.updateMany({
    where: { id: row.id, accountId, objectKey: key, storageFingerprint: row.storageFingerprint,
      deleteAfter: null, reclaimClaimedAt: null, abandonedAt: null },
    data: { writeExpiresAt: attempt.writeExpiresAt },
  })
  if (!updated.count) stale()
}

async function ensureArtifactReservation(tx: Prisma.TransactionClient, options: RecordOptions & {
  accountId: string; userId: string; fileId: string; quotaBytes: bigint | null
}) {
  const { accountId, userId, fileId, key, bytes, digest, quotaBytes } = options
  const size = BigInt(bytes)
  const attempt = attemptRecord(options)
  const fingerprint = attempt === undefined ? null : storageFingerprint(options.storageFingerprint)
  const row = await tx.privateArtifact.findUnique({
    where: { accountId_objectKey: { accountId, objectKey: key } },
  })
  if (row) {
    assertReservationMatches(row, { userId, fileId, key, digest, size })
    await reserveExistingAttempt(tx, { row, attempt, fingerprint, accountId, key })
    return
  }
  if (!await fitsManagedQuota(tx, { accountId, size, quotaBytes })) {
    throw new HttpError(HTTP.CONFLICT, 'INSUFFICIENT_STORAGE', 'Not enough temporary storage.')
  }
  await tx.privateArtifact.create({ data: {
    userId, accountId, fileId, objectKey: key, bytes: size, digest,
    ...(attempt ?? {}), ...(attempt === undefined ? {} : { storageFingerprint: fingerprint }),
  } })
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
    digest: artifact.digest, bytes: BigInt(artifact.bytes), deleteAfter: null,
    reclaimClaimedAt: null, abandonedAt: null }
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
  const request = { abortSignal: AbortSignal.timeout(cleanupRequestTimeoutMs) }
  if (head.ETag !== undefined && head.ETag !== '""') {
    await store.client.send(new DeleteObjectCommand({ ...target, VersionId: head.VersionId, IfMatch: requireStorageEtag(head.ETag) }), request)
    return
  }
  if (head.ETag === '""' && head.VersionId === undefined && head.LastModified !== undefined) {
    await store.client.send(new DeleteObjectCommand({ ...target, IfMatchLastModifiedTime: head.LastModified, IfMatchSize: head.ContentLength }), request)
    return
  }
  stale()
}

async function removeArtifact(row: PrivateArtifact, beforeDelete: () => Promise<boolean>): Promise<'absent' | 'deleted'> {
  const { userId, accountId, fileId, objectKey } = row
  checkKey(objectKey)
  const referenced = await prisma.file.findFirst({ where: { OR: [{ id: fileId },
    { connectedAccountId: accountId, providerFileId: objectKey }] }, select: { id: true } })
  if (referenced) stale()
  const config = await getS3ConfigForAccount(accountId, userId)
  const store = acquireS3Client(config)
  const target = { Bucket: config.bucket, Key: objectKey }
  try {
    let head: HeadObjectCommandOutput
    try {
      head = await store.client.send(new HeadObjectCommand({ ...target, ChecksumMode: 'ENABLED' }),
        { abortSignal: AbortSignal.timeout(cleanupRequestTimeoutMs) })
    } catch (error) {
      if (isNotFound(error)) return 'absent'
      throw error
    }
    if (!await beforeDelete()) stale()
    if (!sameGeneration(row, head) || head.ContentLength !== Number(row.bytes)) stale()
    await deleteArtifactObject({ store, target, head })
    return 'deleted'
  } finally { store.release() }
}

function attemptOfRow(row: PrivateArtifact): ArtifactAttempt | null {
  if (row.attemptId === null || (row.attemptKind !== 'processing' && row.attemptKind !== 'media')) return null
  const parsed = artifactAttemptForKey({ key: row.objectKey, digest: row.digest })
  if (parsed === undefined || parsed.kind !== row.attemptKind || parsed.id !== row.attemptId.toLowerCase()) return null
  return parsed
}

async function sourceOwnerChanged(row: PrivateArtifact): Promise<boolean> {
  const source = await prisma.file.findFirst({ where: { id: row.fileId }, select: { userId: true, connectedAccountId: true } })
  return Boolean(source && (source.userId !== row.userId || source.connectedAccountId !== row.accountId))
}

async function objectKeyReferenced(row: PrivateArtifact): Promise<boolean> {
  if (await prisma.file.findFirst({ where: { connectedAccountId: row.accountId, providerFileId: row.objectKey }, select: { id: true } })) return true
  if (await prisma.mediaJob.findFirst({ where: { outputKey: row.objectKey }, select: { id: true } })) return true
  if (await prisma.compressionObject.findFirst({ where: { accountId: row.accountId, objectId: row.objectKey }, select: { id: true } })) return true
  if (await prisma.aiCanonicalPreview.findFirst({ where: { userId: row.userId, fileId: row.fileId, objectKey: row.objectKey }, select: { id: true } })) return true
  if (await prisma.aiFrameCrop.findFirst({ where: { userId: row.userId, objectKey: row.objectKey }, select: { userId: true } })) return true
  return Boolean(await prisma.aiPeopleThumbnail.findFirst({ where: { userId: row.userId, objectKey: row.objectKey }, select: { userId: true } }))
}

async function receiptReferenced(row: PrivateArtifact): Promise<boolean> {
  const receipt = { path: '$.key', equals: row.objectKey }
  if (await prisma.thumbnailOverride.findFirst({ where: { fileId: row.fileId, OR: [
    { thumbnailReceipt: receipt }, { posterReceipt: receipt },
  ] }, select: { fileId: true } })) return true
  return Boolean(await prisma.savedFrame.findFirst({ where: { fileId: row.fileId, OR: [
    { thumbnailReceipt: receipt }, { posterReceipt: receipt },
  ] }, select: { fileId: true } }))
}

async function artifactIsReferenced(row: PrivateArtifact): Promise<boolean> {
  if (await sourceOwnerChanged(row)) return true
  if (await objectKeyReferenced(row)) return true
  return await receiptReferenced(row)
}

function leaseExpired(job: { leaseExpiresAt: Date | null }, now: Date): boolean {
  return job.leaseExpiresAt !== null && job.leaseExpiresAt <= now
}

async function processingOwnerAllows({ row, attemptId, now }: {
  row: PrivateArtifact; attemptId: string; now: Date
}): Promise<boolean> {
  const job = await prisma.processingJob.findUnique({ where: { id: attemptId }, select: {
    userId: true, sourceFileId: true, status: true, leaseExpiresAt: true,
  } })
  if (!job) return row.verifiedEtag === null || row.abandonedAt !== null
  if (job.userId !== row.userId || job.sourceFileId !== row.fileId) return false
  if (row.verifiedEtag !== null) return job.status === 'failed' || job.status === 'cancelled'
  if (job.status === 'queued') return false
  if (job.status === 'leased') return leaseExpired(job, now)
  return processingStatuses.has(job.status)
}

async function mediaOwnerAllows({ row, attemptId, now }: {
  row: PrivateArtifact; attemptId: string; now: Date
}): Promise<boolean> {
  const job = await prisma.mediaJob.findUnique({ where: { id: attemptId }, select: {
    userId: true, fileId: true, status: true, leaseExpiresAt: true,
  } })
  if (!job) return true
  if (job.userId !== row.userId || job.fileId !== row.fileId) return false
  if (job.status === 'leased') return leaseExpired(job, now)
  return mediaStatuses.has(job.status)
}

async function ownerAllowsReclaim({ row, attempt, now }: {
  row: PrivateArtifact; attempt: ArtifactAttempt; now: Date
}): Promise<boolean> {
  if (attempt.kind === 'processing') return await processingOwnerAllows({ row, attemptId: attempt.id, now })
  if (row.verifiedEtag !== null) return false
  return await mediaOwnerAllows({ row, attemptId: attempt.id, now })
}

function rowClaimWhere(row: PrivateArtifact): Prisma.PrivateArtifactWhereInput {
  return {
    id: row.id, accountId: row.accountId, userId: row.userId, fileId: row.fileId,
    objectKey: row.objectKey, digest: row.digest, bytes: row.bytes,
    storageFingerprint: row.storageFingerprint, attemptKind: row.attemptKind, attemptId: row.attemptId,
    writeExpiresAt: row.writeExpiresAt, verifiedEtag: row.verifiedEtag, verifiedVersion: row.verifiedVersion,
    verifiedModifiedAt: row.verifiedModifiedAt, verifyAfter: row.verifyAfter, abandonedAt: row.abandonedAt,
    deleteAfter: row.deleteAfter, absenceSeenAt: row.absenceSeenAt, reclaimClaimedAt: row.reclaimClaimedAt,
    reclaimAfter: row.reclaimAfter,
  }
}

async function scheduleReclaim(row: PrivateArtifact, next: Date) {
  await prisma.privateArtifact.updateMany({ where: rowClaimWhere(row), data: { reclaimAfter: next } })
    .catch(() => undefined)
}

async function deferClaimed(row: PrivateArtifact, absenceSeenAt?: null) {
  await prisma.privateArtifact.updateMany({
    where: rowClaimWhere(row),
    data: { reclaimAfter: new Date(Date.now() + retryMs),
      ...(absenceSeenAt === undefined ? {} : { absenceSeenAt }) },
  }).catch(() => undefined)
}

async function removeClaimedRow(row: PrivateArtifact) {
  await workerTransaction(async tx => {
    const removed = await tx.privateArtifact.deleteMany({ where: rowClaimWhere(row) })
    if (!removed.count) return
    await requestQuotaRefresh(tx, row.accountId)
  })
}

type ReclaimTarget = {
  config: Awaited<ReturnType<typeof getS3ConfigForAccount>>
  policy: NonNullable<ReturnType<typeof privateArtifactReclaimPolicy>>
}

async function resolveReclaimTarget(row: PrivateArtifact): Promise<ReclaimTarget | null> {
  if (row.storageFingerprint === null) return null
  let config: Awaited<ReturnType<typeof getS3ConfigForAccount>>
  try { config = await getS3ConfigForAccount(row.accountId, row.userId) } catch { return null }
  if (artifactStorageFingerprint(config) !== row.storageFingerprint) return null
  const policy = privateArtifactReclaimPolicy(config)
  if (policy === null) return null
  return { config, policy }
}

async function readArtifactHead(row: PrivateArtifact, config: ReclaimTarget['config']): Promise<HeadObjectCommandOutput | null> {
  const store = acquireS3Client(config)
  try {
    return await store.client.send(new HeadObjectCommand({
      Bucket: config.bucket, Key: row.objectKey, ChecksumMode: 'ENABLED',
    }), { abortSignal: AbortSignal.timeout(cleanupRequestTimeoutMs) })
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  } finally { store.release() }
}

async function deleteClaimedObject({ row, head, config }: {
  row: PrivateArtifact; head: HeadObjectCommandOutput; config: ReclaimTarget['config']
}) {
  const store = acquireS3Client(config)
  try {
    await deleteArtifactObject({ store, target: { Bucket: config.bucket, Key: row.objectKey }, head })
  } finally { store.release() }
}

async function confirmAbsentArtifact(row: PrivateArtifact, now: Date) {
  const seen = row.absenceSeenAt
  if (seen === null) {
    await prisma.privateArtifact.updateMany({
      where: rowClaimWhere(row),
      data: { absenceSeenAt: now, reclaimAfter: new Date(now.getTime() + absenceConfirmMs) },
    })
    return
  }
  if (now.getTime() - seen.getTime() < absenceConfirmMs) {
    await prisma.privateArtifact.updateMany({
      where: rowClaimWhere(row),
      data: { reclaimAfter: new Date(seen.getTime() + absenceConfirmMs) },
    })
    return
  }
  await removeClaimedRow(row)
}

async function reclaimClaimedRow({ row, now, target }: {
  row: PrivateArtifact; now: Date; target: ReclaimTarget
}) {
  const head = await readArtifactHead(row, target.config)
  if (head === null) {
    await confirmAbsentArtifact(row, now)
    return
  }
  if (head.ContentLength !== Number(row.bytes) || !sameGeneration(row, head)) {
    await deferClaimed(row, null)
    return
  }
  const cleared = await prisma.privateArtifact.updateMany({
    where: rowClaimWhere(row),
    data: { absenceSeenAt: null },
  })
  if (!cleared.count) return
  await deleteClaimedObject({ row, head, config: target.config })
  await removeClaimedRow({ ...row, absenceSeenAt: null })
}

async function claimCandidate({ candidate, attempt, now, target }: {
  candidate: PrivateArtifact; attempt: ArtifactAttempt; now: Date; target: ReclaimTarget
}) {
  if (!await ownerAllowsReclaim({ row: candidate, attempt, now }) || await artifactIsReferenced(candidate)) {
    await scheduleReclaim(candidate, new Date(now.getTime() + retryMs))
    return
  }
  const next = new Date(now.getTime() + retryMs)
  const abandonedAt = candidate.verifiedEtag !== null && candidate.abandonedAt === null ? now : candidate.abandonedAt
  const claimed = await prisma.privateArtifact.updateMany({
    where: rowClaimWhere(candidate),
    data: { reclaimClaimedAt: now, reclaimAfter: next, ...(abandonedAt !== candidate.abandonedAt ? { abandonedAt } : {}) },
  })
  if (!claimed.count) return
  const row = { ...candidate, reclaimClaimedAt: now, reclaimAfter: next, abandonedAt }
  try { await reclaimClaimedRow({ row, now, target }) } catch {
    await deferClaimed(row)
    console.warn('[storage] Private artifact attempt cleanup deferred.')
  }
}

async function resumeClaimedCandidate({ candidate, attempt, now, target }: {
  candidate: PrivateArtifact; attempt: ArtifactAttempt; now: Date; target: ReclaimTarget
}) {
  const next = new Date(now.getTime() + retryMs)
  const leased = await prisma.privateArtifact.updateMany({
    where: rowClaimWhere(candidate),
    data: { reclaimAfter: next },
  })
  if (!leased.count) return
  const row = { ...candidate, reclaimAfter: next }
  try {
    if (!await ownerAllowsReclaim({ row, attempt, now }) || await artifactIsReferenced(row)) {
      await deferClaimed(row)
      return
    }
    await reclaimClaimedRow({ row, now, target })
  } catch {
    await deferClaimed(row)
    console.warn('[storage] Private artifact attempt cleanup deferred.')
  }
}

async function processReclaimCandidate(candidate: PrivateArtifact, now: Date) {
  const attempt = attemptOfRow(candidate)
  if (attempt === null || candidate.writeExpiresAt === null || candidate.verifyAfter !== null) {
    await scheduleReclaim(candidate, new Date(now.getTime() + retryMs))
    return
  }
  const target = await resolveReclaimTarget(candidate)
  if (target === null) {
    await scheduleReclaim(candidate, new Date(now.getTime() + retryMs))
    return
  }
  const notBefore = candidate.writeExpiresAt.getTime() + target.policy.hardPutDeadlineMs + target.policy.clockSkewMs
  if (notBefore > now.getTime()) {
    await scheduleReclaim(candidate, new Date(notBefore))
    return
  }
  if (candidate.reclaimClaimedAt === null) {
    await claimCandidate({ candidate, attempt, now, target })
    return
  }
  await resumeClaimedCandidate({ candidate, attempt, now, target })
}

export async function abandonProcessingArtifacts(jobIds: readonly string[]) {
  if (jobIds.length === 0) return
  await prisma.privateArtifact.updateMany({
    where: { attemptKind: 'processing', attemptId: { in: [...jobIds] }, abandonedAt: null, reclaimClaimedAt: null },
    data: { abandonedAt: new Date() },
  })
}

export async function abandonAbortedProcessingArtifacts(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId }, select: { status: true } })
  if (job?.status === 'failed' || job?.status === 'cancelled') await abandonProcessingArtifacts([jobId])
}

export async function cleanPrivateArtifactAttempts() {
  if (!hasConfiguredPrivateArtifactReclaimEndpoint()) return
  const now = new Date()
  const rows = await prisma.privateArtifact.findMany({
    where: {
      storageFingerprint: { not: null },
      attemptKind: { in: ['processing', 'media'] },
      attemptId: { not: null },
      writeExpiresAt: { lte: now },
      verifyAfter: null,
      AND: [
        { OR: [{ deleteAfter: null }, { reclaimClaimedAt: { not: null } }] },
        { OR: [{ reclaimAfter: null }, { reclaimAfter: { lte: now } }] },
        { OR: [{ verifiedEtag: null }, { abandonedAt: { not: null } }, { reclaimClaimedAt: { not: null } }] },
      ],
    },
    orderBy: [{ writeExpiresAt: 'asc' }, { id: 'asc' }],
    take: batchSize,
  })
  for (const row of rows) {
    try { await processReclaimCandidate(row, now) } catch {
      await scheduleReclaim(row, new Date(now.getTime() + retryMs))
      console.warn('[storage] Private artifact attempt cleanup deferred.')
    }
  }
}

export async function cleanPrivateArtifacts() {
  await cleanPrivateArtifactAttempts()
  const rows = await prisma.privateArtifact.findMany({ where: { deleteAfter: { lte: new Date() }, reclaimClaimedAt: null },
    orderBy: { deleteAfter: 'asc' }, take: batchSize })
  for (const row of rows) {
    const where = { id: row.id, userId: row.userId, accountId: row.accountId, deleteAfter: row.deleteAfter, reclaimClaimedAt: null }
    const deleteAfter = new Date(Date.now() + retryMs)
    if (!(await prisma.privateArtifact.updateMany({ where, data: { deleteAfter } })).count) continue
    const scoped = { id: row.id, userId: row.userId, accountId: row.accountId, deleteAfter, reclaimClaimedAt: null }
    try {
      const outcome = await removeArtifact(row, async () => {
        const cleared = await prisma.privateArtifact.updateMany({ where: scoped, data: { absenceSeenAt: null } })
        return cleared.count === 1
      })
      if (outcome === 'absent') {
        const now = Date.now()
        if (row.absenceSeenAt === null) {
          const seen = new Date(now)
          await prisma.privateArtifact.updateMany({ where: scoped,
            data: { absenceSeenAt: seen, deleteAfter: new Date(seen.getTime() + absenceConfirmMs) } })
          continue
        }
        if (now - row.absenceSeenAt.getTime() < absenceConfirmMs) {
          await prisma.privateArtifact.updateMany({ where: scoped,
            data: { deleteAfter: new Date(row.absenceSeenAt.getTime() + absenceConfirmMs) } })
          continue
        }
      }
      await workerTransaction(async tx => {
        if (!(await tx.privateArtifact.deleteMany({ where: { ...where, deleteAfter } })).count) return
        await requestQuotaRefresh(tx, row.accountId)
      })
    } catch {
      console.warn('[storage] Private artifact deletion deferred.')
    }
  }
}
