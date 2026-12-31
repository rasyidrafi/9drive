import { CompleteMultipartUploadCommand, type Part } from '@aws-sdk/client-s3'
import { Prisma, type UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { createAuditLog } from '../../utils/audit.js'
import { HTTP } from '../../utils/http-status.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'
import { enqueueInTransaction } from '../media/queue.js'
import { requireStorageEtag } from '../s3/direct-requirements.js'
import { uploadedPart } from '../s3/uploaded-part.js'
import { UPLOAD_MEDIA_PRIORITY, resumablePublication } from './publication.js'
import {
  abortProviderUpload,
  type Config,
  cleanUnknownUpload,
  isS3Error,
  objectMatches,
  type ProviderLease,
  requireAccountId,
  withS3Upload,
} from './s3-multipart-provider.js'
import { recordUsage } from './s3-multipart-space.js'
import {
  busyError,
  claim,
  expiredError,
  hasFinalPart,
  hasUploadId,
  initReceipt,
  type LockedSession,
  type Manifest,
  manifestOf,
  nextTimestamp,
  partSizeOf,
  progress,
  release,
  retireMultipartSession,
  scoped,
  snapshot,
  uploadIdOf,
  upstreamError,
} from './s3-multipart-state.js'

async function findOwnedFolder(tx: Prisma.TransactionClient, { folderId, userId }: UploadSession) {
  if (typeof folderId !== 'string' || folderId === '') return null
  return await tx.folder.findFirst({
    where: { id: folderId, userId, deletedAt: null },
    select: { id: true },
  })
}

async function publish(session: UploadSession, { config, key }: { config: Config; key: string }) {
  const committed = await prisma.$transaction(async (tx) => {
    // WHY: Atomically replace the hold with usage, taking locks in admission order.
    await recordUsage(tx, {
      accountId: config.connectedAccountId,
      userId: session.userId,
      quota: config.quotaBytes,
      size: session.sizeBytes,
    })
    const changed = await tx.uploadSession.updateMany({
      where: snapshot(session),
      data: {
        status: 'completed',
        cancelRequestedAt: null,
        s3Offset: session.sizeBytes,
        completedAt: new Date(),
        s3UpdatedAt: nextTimestamp(session.s3UpdatedAt),
        s3UploadId: null,
        s3Parts: initReceipt(session) ?? Prisma.DbNull,
      },
    })
    if (!changed.count) throw busyError()
    const folder = await findOwnedFolder(tx, session)
    const file = await tx.file.create({
      data: {
        ...(await resumablePublication(tx, session)),
        id: session.id,
        userId: session.userId,
        connectedAccountId: config.connectedAccountId,
        folderId: folder?.id ?? null,
        provider: 's3',
        providerFileId: key,
        name: session.fileName,
        mimeType: session.mimeType,
        sizeBytes: session.sizeBytes,
      },
    })
    await enqueueInTransaction(tx, { file, priority: UPLOAD_MEDIA_PRIORITY })
    await enqueueAutomaticInTransaction(tx, file)
    return file
  })
  await createAuditLog(session.userId, { action: 'UPLOAD_FILE', entityType: 'file', entityId: committed.id, metadata: {
    name: committed.name,
    size: String(committed.sizeBytes),
  } })
  return progress({ ...session, status: 'completed' })
}

type FinalPartExpectation = { number: number; bytes: number; checksum: string; sameEtag: boolean; unreported: Manifest['unreported'] }
type FinalPartLookup = { kind: 'gone' } | { kind: 'part'; part: Part | undefined }
type FinalPartRequest = ProviderLease & { manifest: Manifest; number: number }

function finalPartExpectation(session: LockedSession, manifest: Manifest): FinalPartExpectation {
  if (!hasFinalPart(session, manifest)) throw expiredError()
  const number = manifest.etags.length
  const partSize = partSizeOf(session)
  const bytes = Number(session.sizeBytes - BigInt(partSize) * BigInt(number - 1))
  const checksum = manifest.checksums.at(number - 1)
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > partSize || checksum === undefined)
    throw expiredError()
  return { number, bytes, checksum, sameEtag: false, unreported: manifest.unreported }
}

async function lookupFinalPart(session: LockedSession, { manifest, config, client, abortSignal, number }: FinalPartRequest): Promise<FinalPartLookup> {
  try {
    const part = await uploadedPart(client, {
      target: { Bucket: config.bucket, Key: manifest.key, UploadId: uploadIdOf(session) },
      number,
      signal: abortSignal,
    })
    return { kind: 'part', part }
  } catch (error) {
    // WHY: A lost completion reply leaves no multipart upload; finalize proves publication before publishing.
    if (isS3Error(error, { name: 'NoSuchUpload', status: HTTP.NOT_FOUND })) return { kind: 'gone' }
    throw error
  }
}

function checksumMatches(part: Part, expected: FinalPartExpectation) {
  if (part.ChecksumSHA256 === undefined) return expected.unreported === true && expected.sameEtag
  return part.ChecksumSHA256 === expected.checksum
}

function verifiedFinalEtag(part: Part, expected: FinalPartExpectation) {
  const { ETag } = part
  // WHY: A provider without checksums can confirm the acknowledged ETag, not establish a different part.
  if (part.PartNumber !== expected.number || part.Size !== expected.bytes || ETag === undefined || ETag === '' ||
      !checksumMatches(part, expected))
    throw upstreamError()
  return ETag
}

async function replaceFinalEtag(session: LockedSession, { manifest, etag }: { manifest: Manifest; etag: string }): Promise<Manifest> {
  const updated: Manifest = { ...manifest, etags: [...manifest.etags.slice(0, -1), etag] }
  const { count } = await prisma.uploadSession.updateMany({
    where: snapshot(session),
    data: { s3Parts: updated },
  })
  if (!count) throw busyError()
  return updated
}

export async function reconcileFinalPart(
  session: LockedSession,
  lease: ProviderLease & { manifest: Manifest },
): Promise<Manifest> {
  const { manifest } = lease
  const expected = finalPartExpectation(session, manifest)
  const lookup = await lookupFinalPart(session, { ...lease, number: expected.number })
  if (lookup.kind === 'gone') return manifest
  const { part } = lookup
  if (part === undefined) throw upstreamError()
  const sameEtag = part.ETag === manifest.etags.at(expected.number - 1)
  const etag = verifiedFinalEtag(part, { ...expected, sameEtag })
  if (part.ChecksumSHA256 === undefined) requireStorageEtag(etag)
  if (sameEtag) return manifest
  return await replaceFinalEtag(session, { manifest, etag })
}

export async function finalize(
  session: UploadSession,
  { manifest, config, client, abortSignal }: ProviderLease & { manifest: Manifest },
) {
  try {
    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: config.bucket,
        Key: manifest.key,
        UploadId: uploadIdOf(session),
        MultipartUpload: {
          Parts: manifest.etags.map((ETag, index) => ({ ETag, PartNumber: index + 1, ChecksumSHA256: manifest.unreported ? undefined : manifest.checksums.at(index) })),
        },
      }),
      { abortSignal },
    )
  } catch {
    // WHY: NoSuchUpload can follow a lost completion reply; verify the exact object before publishing.
    if (
      !(await objectMatches(client, {
        bucket: config.bucket,
        key: manifest.key,
        session,
        abortSignal,
      }))
    ) {
      // WHY: Missing object or stale metadata is ambiguous, not proof of abandonment; keep the session recoverable.
      throw upstreamError()
    }
  }
  try {
    return await publish(session, { config, key: manifest.key })
  } catch (error) {
    // WHY: The remote operation settled; publication can retry immediately.
    await release(session).catch(() => undefined)
    throw error
  }
}

async function abortOrPublish(locked: LockedSession, { provider, requestSignal }: {
  provider: { pending: boolean }; requestSignal: AbortSignal | undefined
}) {
  // WHY: Without credentials, keep recovery state rather than assuming cancellation won.
  requireAccountId(locked)
  const manifest = manifestOf(locked)
  return await withS3Upload(locked, {
    requestSignal,
    work: async ({ config, client, abortSignal }) => {
      abortSignal.throwIfAborted()
      const target = { bucket: config.bucket, key: manifest.key, abortSignal }
      provider.pending = true
      if (!hasUploadId(locked.s3UploadId)) {
        await cleanUnknownUpload(client, target)
        provider.pending = false
        return false
      }
      await abortProviderUpload(client, { ...target, uploadId: locked.s3UploadId })
      provider.pending = false
      // WHY: Completion may have beaten cancellation before the DB commit.
      if (
        !hasFinalPart(locked, manifest) ||
        !(await objectMatches(client, { ...target, session: locked }))
      )
        return false
      await publish(locked, { config, key: manifest.key })
      return true
    },
  })
}

export async function abortS3Multipart(session: UploadSession, requestSignal?: AbortSignal): Promise<'completed' | 'canceled'> {
  requestSignal?.throwIfAborted()
  const settled = cancelOutcome(session)
  if (settled !== null) return settled
  const locked = await claim(session, { cancel: true })
  if (!locked) {
    const latest = await prisma.uploadSession.findFirst({ where: scoped(session) })
    const outcome = cancelOutcome(latest)
    if (outcome !== null) return outcome
    throw busyError()
  }
  return await cancelLockedUpload(locked, { previous: session, requestSignal })
}

function cancelOutcome(session: UploadSession | null) {
  if (!session || session.status === 'canceled') return 'canceled'
  if (session.status === 'completed') return 'completed'
  return null
}

async function cancelLockedUpload(locked: LockedSession, { previous, requestSignal }: {
  previous: UploadSession; requestSignal: AbortSignal | undefined
}) {
  let done = false
  const provider = { pending: false }
  try {
    if (await abortOrPublish(locked, { provider, requestSignal })) {
      done = true
      return 'completed'
    }
    const retired = await retireMultipartSession(locked)
    if (!retired.count) throw busyError()
    done = true
    return 'canceled'
  } finally {
    // WHY: Restore the inactivity date after settled failures so expiry can retry on its next sweep.
    if (!done && !provider.pending)
      await prisma.uploadSession
        .updateMany({
          where: snapshot(locked),
          data: { status: previous.status, s3UpdatedAt: previous.s3UpdatedAt },
        })
        .catch(() => undefined)
  }
}
