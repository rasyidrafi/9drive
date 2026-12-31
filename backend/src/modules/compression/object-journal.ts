import { validationFingerprint } from './worker-proof.js'
import { sourcePin } from '../s3/source-condition.js'
import { requestQuotaRefresh } from '../s3/quota-holds.js'
import { lockStorageQuotaSnapshot } from '../s3/managed-quota.js'
import type { CompressionJob, CompressionObject, File } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { conflict, inspectVersion, sameOutputPin, type ObjectInfo, provider, type StorageContext } from './provider.js'
import { keepClip } from './review-clips.js'
import { hasValue, session } from './transfer.js'

type JournalJob = (CompressionJob & { file: File }) | null
type JournalStorage = { context: StorageContext; store: ReturnType<typeof provider> }

// WHY: Only a permanent file deletion can release a retained object.
export async function reconcile(row: CompressionObject) {
  if (row.state === 'retained') return
  const { accountId, userId, objectId, jobId } = row
  const account = await prisma.connectedAccount.findFirst({
    where: { id: accountId, userId, status: 'connected' },
  })
  if (account?.provider !== 's3') return
  const job = await prisma.compressionJob.findUnique({
    where: { id: jobId },
    include: { file: true },
  })
  const context: StorageContext = {
    id: job?.fileId ?? jobId,
    userId,
    provider: account.provider,
    connectedAccountId: accountId,
    connectedAccount: account,
    providerFileId: job?.file.providerFileId ?? '',
  }
  const storage = { context, store: provider(context) }
  const referenced = await prisma.file.findFirst({
    where: { connectedAccountId: accountId, providerFileId: objectId },
  })
  if (await reconcileReference(storage, { row, job, referenced })) await closeJournal(row)
}

async function reconcileReference(
  storage: JournalStorage,
  {
    row,
    job,
    referenced,
  }: {
    row: CompressionObject
    job: JournalJob
    referenced: File | null
  },
) {
  if (row.state === 'promote') {
    if (!referenced || referenced.id !== job?.fileId || job.status !== 'completed') conflict()
    await promoteReferenced(storage, { row, file: referenced })
    return true
  }
  if (referenced) conflict()
  if (row.state === 'retire') return await retireOriginal(storage, { row, job })
  return await reconcileUnreferenced(storage, { row, job })
}

// WHY: A discarded output whose HEAD flipped strong->"" can only be bound
// WHY: by the job's stored timestamp + digest. Originals retired after
// WHY: publication have no such record here and fail closed instead.
function outputBinding(job: JournalJob, row: CompressionObject) {
  return job?.objectId === row.objectId && hasValue(job.sha256) && job.sha256 !== '' ?
    { digest: job.sha256, knownModifiedMs: job.outputModifiedAt?.getTime() } : undefined
}

type PublishedJob = NonNullable<JournalJob>

function verifiedSourceDigest(job: PublishedJob, { row, pin, outputEtag }: { row: CompressionObject; pin: string; outputEtag: string }) {
  const digest = pin.split(':')[2]
  if (!digest || job.workerProof !== validationFingerprint({ ...job, file: { contentSha256: digest } }, outputEtag) ||
    job.sourceEtag !== pin || job.originalBytes !== row.bytes || job.sha256 !== job.file.contentSha256 || job.file.pendingSha256 != null) conflict()
  return digest
}

async function removeDatedSource({ store, context }: JournalStorage, { row, digest }: { row: CompressionObject; digest: string }) {
  const source = await store.inspect(context, row.objectId)
  if (!source) return
  if (hasValue(source.versionId) || source.size !== row.bytes || source.modifiedMs === undefined ||
    sourcePin(source, { digest }) !== row.etag) conflict()
  await store.removeDated(context, { id: row.objectId, modifiedMs: source.modifiedMs, size: source.size })
}

function assertPublished(job: JournalJob, row: CompressionObject): asserts job is PublishedJob & { outputEtag: string } {
  // WHY: Never remove the old generation until the new one is still published and verified.
  if (!job || job.userId !== row.userId || job.file.userId !== row.userId ||
    job.file.connectedAccountId !== row.accountId || job.status !== 'completed' ||
    job.objectId !== job.file.providerFileId || job.objectId === row.objectId || !hasValue(job.outputEtag)) conflict()
}

async function retireOriginal(storage: JournalStorage, { row, job }: { row: CompressionObject; job: JournalJob }) {
  assertPublished(job, row)
  await storage.store.requireUnversioned(storage.context)
  const output = await inspectVersion(storage.context, {
    id: job.file.providerFileId, etag: job.outputEtag, size: job.file.sizeBytes, sha256: job.file.contentSha256,
  })
  verifyObject(output, { size: job.file.sizeBytes, checksum: job.file.checksum, etag: job.outputEtag, digest: job.file.contentSha256, knownModifiedMs: job.outputModifiedAt?.getTime() })
  if (row.etag?.startsWith('modified:')) {
    const digest = verifiedSourceDigest(job, { row, pin: row.etag, outputEtag: job.outputEtag })
    await removeDatedSource(storage, { row, digest })
  } else await removeUnreferenced({ storage, row })
  // WHY: Do not close retirement on a gateway acknowledgement while the original is still visible.
  return await storage.store.inspect(storage.context, row.objectId) === null
}

async function markUnreferencedDiscard({ row, job }: { row: CompressionObject; job: JournalJob }) {
  // WHY: Persist discard intent before removing an object whose job may no longer exist.
  if (job?.objectId !== row.objectId) {
    await prisma.compressionObject.updateMany({ where: { id: row.id, state: row.state }, data: { state: 'discard' } })
  }
}

async function reconcileUnreferenced(
  storage: JournalStorage,
  { row, job }: { row: CompressionObject; job: JournalJob },
) {
  if (row.state !== 'discard') {
    // WHY: Clips stay while a review is live; once the job leaves review the journal discards and removes them.
    if (row.state === 'clip' && keepClip(row, job)) return false
    await markUnreferencedDiscard({ row, job })
    return false
  }
  if (job?.objectId === row.objectId && !['discarded', 'expired', 'failed', 'skipped'].includes(job.status)) conflict()
  return await removeUnreferenced({ storage, row, binding: outputBinding(job, row) })
}

async function promoteReferenced(
  { context, store }: JournalStorage,
  { row, file }: { row: CompressionObject; file: File },
) {
  if (!hasValue(row.etag)) conflict()
  const info = await inspectVersion(context, { id: row.objectId, etag: row.etag, size: row.bytes, sha256: file.contentSha256 })
  verifyObject(info, {
    size: file.sizeBytes,
    checksum: file.checksum,
    etag: row.etag,
    digest: file.contentSha256,
  })
  await store.promote(context, { id: row.objectId, name: file.name, etag: row.etag })
}

function verifyObject(
  info: ObjectInfo | null,
  expected: { size: bigint | null; checksum: string | null; etag?: string | null; digest?: string | null; knownModifiedMs?: number },
) {
  // WHY: inspectVersion returns the canonical pin; a stored strong ETag must
  // WHY: still match after a strong->"" flip (size+modified+digest), while a
  // WHY: stored dated pin must match by its own digest component.
  if (
    !info ||
    info.size !== expected.size ||
    info.checksum !== expected.checksum ||
    (expected.etag !== undefined && expected.etag !== null && expected.etag !== '' &&
      !sameOutputPin({ pin: expected.etag, info, expected: { digest: expected.digest, size: expected.size, knownModifiedMs: expected.knownModifiedMs } }))
  )
    conflict()
}

type RemoveUnreferencedOptions = {
  storage: JournalStorage
  row: CompressionObject
  binding?: { digest: string; knownModifiedMs?: number }
}

type RemoveOutputOptions = {
  storage: JournalStorage
  row: CompressionObject & { etag: string }
  info: ObjectInfo
  binding?: { digest: string; knownModifiedMs?: number }
}

async function removeDatedOutput(options: RemoveOutputOptions) {
  const { storage: { context, store }, row, info } = options
  // WHY: Dated output discard reuses the source dated delete (date+size
  // WHY: conditional). The pin carries the verified digest; deletion is
  // WHY: allowed only while live size+modified still bind to that pin.
  if (hasValue(info.versionId) || info.modifiedMs === undefined ||
    !sameOutputPin({ pin: row.etag, info, expected: { digest: row.etag.split(':')[2], size: row.bytes } })) conflict()
  await store.removeDated(context, { id: row.objectId, modifiedMs: info.modifiedMs, size: info.size })
}

async function removeStrongOutput(options: RemoveOutputOptions) {
  const { storage: { context, store }, row, info, binding } = options
  if (!sameOutputPin({ pin: row.etag, info, expected: { digest: binding?.digest, size: row.bytes, knownModifiedMs: binding?.knownModifiedMs } })) conflict()
  /* WHY: The gate above accepts a strong pin whose live ETag flipped to "".
   * IfMatch would then name a validator the object no longer reports, so
   * discard through the dated condition instead when unversioned. */
  if ((info.observedEtag ?? info.etag) === '""') {
    if (hasValue(info.versionId) || info.modifiedMs === undefined) conflict()
    await store.removeDated(context, { id: row.objectId, modifiedMs: info.modifiedMs, size: info.size })
    return
  }
  await store.remove(context, { id: row.objectId, etag: row.etag })
}

async function removeLiveObject(options: RemoveUnreferencedOptions & { info: ObjectInfo | null }) {
  const { storage, row, binding, info } = options
  if (!info) return
  if (!hasValue(row.etag) || info.size !== row.bytes) conflict()
  const pinned = { ...row, etag: row.etag }
  if (pinned.etag.startsWith('modified:')) await removeDatedOutput({ storage, row: pinned, info })
  else await removeStrongOutput({ storage, row: pinned, info, binding })
}

async function removeUnreferenced(options: RemoveUnreferencedOptions): Promise<boolean> {
  const { storage, row, binding } = options
  const { context, store } = storage
  if (hasValue(row.session)) await store.abort(context, session(row))
  const info = await inspectVersion(context, { id: row.objectId, etag: row.etag, size: row.bytes, sha256: binding?.digest })
  await removeLiveObject({ ...options, info })
  return true
}

async function closeJournal(row: CompressionObject) {
  const { accountId } = row
  const where = { id: row.id, state: row.state }
  // WHY: Commit quota refresh intent with journal deletion so a failed LIST doesn't replay reconciliation.
  await prisma.$transaction(async (tx) => {
    // WHY: Take the audit lock before the delete trigger takes the managed ledger lock.
    if (row.state === 'promote' && !await lockStorageQuotaSnapshot(tx, accountId)) conflict()
    if (!(await tx.compressionObject.deleteMany({ where })).count) return
    if (row.state === 'promote') {
      const charged = await tx.storageAccount.updateMany({ where: { connectedAccountId: accountId },
        data: { usedBytes: { increment: row.bytes }, availableBytes: { decrement: row.bytes } } })
      if (!charged.count) conflict()
    }
    await requestQuotaRefresh(tx, accountId)
  })
}
