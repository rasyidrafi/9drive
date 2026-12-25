import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  HeadObjectCommand, ListMultipartUploadsCommand, UploadPartCommand, type S3Client,
} from '@aws-sdk/client-s3'
import { Prisma, type UploadSession } from '@prisma/client'
import type { Request } from 'express'
import { randomUUID } from 'node:crypto'
import { finished } from 'node:stream/promises'
import { prisma } from '../../config/prisma.js'
import { uploadPublication } from './publication.js'
import { createAuditLog } from '../../utils/audit.js'
import { HttpError } from '../../utils/http-error.js'
import { buildS3ObjectKey, acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { enqueueInTransaction } from '../media/queue.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'

const MiB = 1024n * 1024n
export const S3_MULTIPART_THRESHOLD = 16n * MiB
const MAX_PARTS = 10_000n
const MAX_SIZE = 5n * 1024n * 1024n * MiB // Also compatible with S3 providers implementing the traditional 5 TiB limit.
const OPERATION_MS = 10 * 60_000
const SINGLE_WRITE_HOLD_MS = 24 * 60 * 60_000
const metadataKey = '9drive-upload-session'

type Manifest = { key: string; etags: string[] }
type S3Progress = { status: 'uploading' | 'completed'; offset: string; partSize?: number }
type S3ChunkResult = S3Progress & { code?: 'UPLOAD_OFFSET_MISMATCH' | 'UPLOAD_SESSION_BUSY' }

export function s3MultipartPartSize(size: bigint) {
  if (size > MAX_SIZE) throw new HttpError(400, 'UPLOAD_TOO_LARGE', 'File exceeds the supported S3 object size.')
  // Increase in whole MiB so even the largest object uses at most 10,000 parts.
  const units = (size + MAX_PARTS * MiB - 1n) / (MAX_PARTS * MiB)
  return Number((units > 8n ? units : 8n) * MiB)
}

export function s3SpaceHolds(): Prisma.UploadSessionWhereInput {
  return { OR: [
    { status: { in: ['s3_multipart', 's3_busy'] } },
    // A disconnected provider may already hold the object. Reserve its bytes until reconciliation.
    { status: 's3_sending', cancelRequestedAt: { not: null } },
    { status: { in: ['s3_sending', 's3_form'] }, s3UpdatedAt: { gte: new Date(Date.now() - SINGLE_WRITE_HOLD_MS) } },
  ] }
}

// Reservations live in UploadSession, rather than in an availableBytes deduction
// that a periodic bucket LIST could erase. Serialize admissions on the storage row.
export async function reserveS3Space<T>(accountId: string, quota: bigint | null, size: bigint, write: (tx: Prisma.TransactionClient) => Promise<T>) {
  if (quota === null) return write(prisma)
  return prisma.$transaction(async tx => {
    const [storage] = await tx.$queryRaw<{ totalBytes: bigint | null; availableBytes: bigint | null }[]>`
      SELECT total_bytes AS totalBytes, available_bytes AS availableBytes FROM storage_accounts
      WHERE connected_account_id = ${accountId} FOR UPDATE
    `
    const held = await tx.uploadSession.aggregate({
      where: { targetConnectedAccountId: accountId, ...s3SpaceHolds() }, _sum: { sizeBytes: true },
    })
    const compression = await tx.compressionObject.aggregate({
      where: { accountId, state: { in: ['uploading', 'staged', 'promote'] } }, _sum: { bytes: true },
    })
    if (!storage || storage.totalBytes !== quota || storage.availableBytes === null || storage.availableBytes - (held._sum.sizeBytes ?? 0n) - (compression._sum.bytes ?? 0n) < size) {
      throw new HttpError(400, 'NO_ACCOUNT_WITH_ENOUGH_SPACE', 'Not enough storage space.')
    }
    return write(tx)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export async function recordS3Usage(tx: Prisma.TransactionClient, accountId: string, quota: bigint | null, size: bigint) {
  await tx.storageAccount.updateMany({
    where: { connectedAccountId: accountId, totalBytes: quota },
    data: { usedBytes: { increment: size }, ...(quota !== null ? { availableBytes: { decrement: size } } : {}) },
  })
}

function scoped(session: UploadSession) {
  return { id: session.id, userId: session.userId }
}

function snapshot(session: UploadSession) {
  return { ...scoped(session), status: session.status, s3UpdatedAt: session.s3UpdatedAt, s3Offset: session.s3Offset }
}

function nextTimestamp(previous: Date | null) {
  return new Date(Math.max(Date.now(), (previous?.getTime() ?? 0) + 1))
}

function freshBusy(session: UploadSession) {
  return session.status === 's3_busy' && (session.s3UpdatedAt?.getTime() ?? 0) > Date.now() - UPLOAD_LEASE_MS
}

const busyError = () => new HttpError(409, 'UPLOAD_SESSION_BUSY', 'A request is already working on this upload.')
const expiredError = () => new HttpError(410, 'UPLOAD_SESSION_EXPIRED', 'This multipart upload is unavailable. Start a new upload.')
const upstreamError = () => new HttpError(502, 'S3_MULTIPART_FAILED', 'The storage provider could not process this multipart upload. Retry the upload.')

function progress(session: UploadSession): S3Progress {
  return session.status === 'completed'
    ? { status: 'completed', offset: String(session.sizeBytes) }
    : { status: 'uploading', offset: String(session.s3Offset), partSize: session.s3PartSize! }
}

function manifestOf(session: UploadSession): Manifest {
  const manifest = session.s3Parts as Manifest | null
  if (!manifest?.key || !Array.isArray(manifest.etags)) throw expiredError()
  return manifest
}

function finalPartRecorded(session: UploadSession, manifest: Manifest) {
  return BigInt(manifest.etags.length) * BigInt(session.s3PartSize!) >= session.sizeBytes
}

function s3Error(error: unknown, name: string, status?: number) {
  const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null
  return failure?.name === name || (status !== undefined && failure?.$metadata?.httpStatusCode === status)
}

async function abortProviderUpload(client: S3Client, bucket: string, key: string, uploadId: string, abortSignal: AbortSignal) {
  try {
    await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }), { abortSignal })
    return true
  } catch (error) {
    if (!s3Error(error, 'NoSuchUpload', 404)) throw error
    return false
  }
}

async function cleanUnknownUpload(client: S3Client, bucket: string, key: string, abortSignal: AbortSignal) {
  // Rare crash window: S3 created the upload, but its ID never made it into MySQL.
  // List by the generated session key and abort only exact matches (including any
  // duplicates created by S3 retries). Ordinary resumes never require bucket LIST.
  let KeyMarker: string | undefined
  let UploadIdMarker: string | undefined
  do {
    const page = await client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: key, KeyMarker, UploadIdMarker }), { abortSignal })
    for (const upload of page.Uploads ?? []) {
      if (upload.Key === key && upload.UploadId) await abortProviderUpload(client, bucket, key, upload.UploadId, abortSignal)
    }
    if (!page.IsTruncated) return
    KeyMarker = page.NextKeyMarker
    UploadIdMarker = page.NextUploadIdMarker
  } while (KeyMarker)
}

export async function initS3Multipart(data: Pick<UploadSession, 'userId' | 'folderId' | 'fileName' | 'mimeType' | 'sizeBytes'>, accountId: string) {
  const partSize = s3MultipartPartSize(data.sizeBytes)
  const config = await getS3ConfigForAccount(accountId, data.userId)
  const id = randomUUID()
  const key = buildS3ObjectKey(config, data.userId, id, data.fileName)
  const session = await reserveS3Space(accountId, config.quotaBytes, data.sizeBytes, tx => tx.uploadSession.create({
    data: { ...data, id, targetConnectedAccountId: accountId, status: 's3_busy', s3PartSize: partSize, s3Parts: { key, etags: [] }, s3UpdatedAt: new Date() },
  }))
  // Create is not idempotent. If its only response is lost, cleanup can look up
  // the unique key instead of leaving duplicate multipart uploads behind.
  const { client, release: releaseClient } = acquireS3Client(config, { maxAttempts: 1 })
  let uploadId: string | undefined
  try {
    const result = await client.send(new CreateMultipartUploadCommand({
      Bucket: config.bucket, Key: key, ContentType: data.mimeType, Metadata: { [metadataKey]: id },
    }), { abortSignal: AbortSignal.timeout(OPERATION_MS) })
    uploadId = result.UploadId
    if (!uploadId) throw upstreamError()
    const { count } = await prisma.uploadSession.updateMany({
      where: snapshot(session),
      data: { s3UploadId: uploadId, status: 's3_multipart', s3UpdatedAt: nextTimestamp(session.s3UpdatedAt) },
    })
    if (!count) throw expiredError()
    return { provider: 's3' as const, sessionId: id, partSize, offset: 0 }
  } catch (error) {
    // A database acknowledgement can also be lost. Do not abort a session whose
    // upload ID was already committed; leave uncertain state for the expiry worker.
    const current = await prisma.uploadSession.findFirst({ where: scoped(session) }).catch(() => undefined)
    if (current === null || (current?.status === 's3_busy' && current.s3UploadId === null && current.s3UpdatedAt?.getTime() === session.s3UpdatedAt?.getTime())) {
      try {
        const signal = AbortSignal.timeout(30_000)
        let certain = Boolean(uploadId)
        if (uploadId) await abortProviderUpload(client, config.bucket, key, uploadId, signal)
        else {
          // Definitive rejection did not open an upload. Otherwise try discovering the ID.
          const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode
          certain = Boolean(status && [400, 401, 403, 404].includes(status))
          if (!certain) await cleanUnknownUpload(client, config.bucket, key, signal)
        }
        // A lost Create response can arrive at S3 after our LIST. Retain the
        // unique key for the expiry sweep to repeat cleanup after the deadline.
        if (certain) await prisma.uploadSession.deleteMany({ where: snapshot(session) })
      } catch { /* Keep the reservation and key for expiry to retry cleanup. */ }
    }
    throw upstreamError()
  } finally {
    releaseClient()
  }
}

async function claim(session: UploadSession, allowCancelPending = false) {
  if (freshBusy(session) || !['s3_multipart', 's3_busy'].includes(session.status)) return null
  if (!allowCancelPending && session.cancelRequestedAt) return null
  const token = nextTimestamp(session.s3UpdatedAt)
  const { count } = await prisma.uploadSession.updateMany({
    where: { ...snapshot(session), cancelRequestedAt: session.cancelRequestedAt ?? null }, data: { status: 's3_busy', s3UpdatedAt: token },
  })
  return count ? { ...session, status: 's3_busy', s3UpdatedAt: token } : null
}

async function release(session: UploadSession, offset = session.s3Offset, manifest?: Manifest) {
  const result = await prisma.uploadSession.updateMany({
    where: snapshot(session), data: { status: 's3_multipart', s3Offset: offset, s3UpdatedAt: nextTimestamp(session.s3UpdatedAt), ...(manifest ? { s3Parts: manifest } : {}) },
  })
  return result.count
}

async function reload(session: UploadSession) {
  const latest = await prisma.uploadSession.findFirst({ where: scoped(session) })
  if (!latest) throw expiredError()
  return latest
}

async function objectMatches(client: S3Client, bucket: string, key: string, session: UploadSession, abortSignal: AbortSignal) {
  try {
    const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal })
    return object.Metadata?.[metadataKey] === session.id && object.ContentLength === Number(session.sizeBytes)
  } catch (error) {
    if (s3Error(error, 'NotFound', 404)) return false
    throw error
  }
}

type Config = Awaited<ReturnType<typeof getS3ConfigForAccount>>

async function publish(session: UploadSession, config: Config, key: string) {
  const committed = await prisma.$transaction(async tx => {
    // Keep the quota update and hold removal atomic. Lock storage before session,
    // the same order as admission, so completion cannot deadlock with admission.
    await recordS3Usage(tx, config.connectedAccountId, config.quotaBytes, session.sizeBytes)
    const changed = await tx.uploadSession.updateMany({
      where: snapshot(session), data: {
        status: 'completed', cancelRequestedAt: null, s3Offset: session.sizeBytes, completedAt: new Date(), s3UpdatedAt: nextTimestamp(session.s3UpdatedAt),
        s3UploadId: null, s3Parts: Prisma.DbNull,
      },
    })
    if (!changed.count) throw busyError()
    const folder = session.folderId ? await tx.folder.findFirst({ where: { id: session.folderId, userId: session.userId, deletedAt: null }, select: { id: true } }) : null
    const file = await tx.file.create({ data: {
      ...await uploadPublication(tx),
      id: session.id, userId: session.userId, connectedAccountId: config.connectedAccountId,
      folderId: folder?.id ?? null, provider: 's3', providerFileId: key,
      name: session.fileName, mimeType: session.mimeType, sizeBytes: session.sizeBytes,
    } })
    await enqueueInTransaction(tx, file, 50)
    await enqueueAutomaticInTransaction(tx, file)
    return file
  })
  await createAuditLog(session.userId, 'UPLOAD_FILE', 'file', committed.id, { name: committed.name, size: String(committed.sizeBytes) })
  return progress({ ...session, status: 'completed' })
}

async function finalize(session: UploadSession, manifest: Manifest, config: Config, client: S3Client, abortSignal: AbortSignal) {
  try {
    await client.send(new CompleteMultipartUploadCommand({
      Bucket: config.bucket, Key: manifest.key, UploadId: session.s3UploadId!,
      MultipartUpload: { Parts: manifest.etags.map((ETag, n) => ({ ETag, PartNumber: n + 1 })) },
    }), { abortSignal })
  } catch (error) {
    // If completion succeeded but its reply/DB commit was lost, S3 reports
    // NoSuchUpload on replay. Confirm this precise object before publishing.
    if (!await objectMatches(client, config.bucket, manifest.key, session, abortSignal)) {
      if (s3Error(error, 'NoSuchUpload')) throw expiredError()
      throw upstreamError()
    }
  }
  try {
    return await publish(session, config, manifest.key)
  } catch (error) {
    // Complete (or HEAD reconciliation) confirmed the object, so the remote
    // operation has settled. Permit an immediate publication retry.
    await release(session).catch(() => undefined)
    throw error
  }
}

async function withS3Upload<T>(session: UploadSession, work: (config: Config, client: S3Client, abortSignal: AbortSignal) => Promise<T>, requestSignal?: AbortSignal) {
  if (!session.targetConnectedAccountId) throw new HttpError(409, 'ACCOUNT_DISCONNECTED', 'Storage was disconnected.')
  const config = await getS3ConfigForAccount(session.targetConnectedAccountId, session.userId)
  const { client, release: releaseClient } = acquireS3Client(config)
  // Set a deadline shorter than the persisted lease. A process crash lets a
  // later request reclaim the lease and replay the same part ordinal.
  const deadline = AbortSignal.timeout(Math.max(1, session.s3UpdatedAt!.getTime() + OPERATION_MS - Date.now()))
  const signal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline
  try {
    if (session.s3UpdatedAt!.getTime() + OPERATION_MS <= Date.now()) throw busyError()
    return await work(config, client, signal)
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw upstreamError()
  } finally {
    releaseClient()
  }
}

export async function getS3MultipartProgress(session: UploadSession): Promise<S3Progress> {
  if (session.status === 'completed') return progress(session)
  const manifest = manifestOf(session)
  if (!session.s3UploadId && !freshBusy(session)) throw expiredError()
  if (!session.s3UploadId || !finalPartRecorded(session, manifest)) return progress(session)
  const locked = await claim(session)
  if (!locked) return progress(await reload(session))
  // If the provider outcome is uncertain, retain the fence for later
  // reconciliation. A failure before dispatch is immediately retryable.
  let started = false
  try {
    return await withS3Upload(locked, (config, client, signal) => {
      started = true
      return finalize(locked, manifest, config, client, signal)
    })
  } finally {
    if (!started) await release(locked).catch(() => undefined)
  }
}

export async function receiveS3MultipartPart(req: Request, session: UploadSession, start: bigint, end: bigint, requestSignal?: AbortSignal): Promise<S3ChunkResult> {
  if (session.status === 'completed') return progress(session)
  const size = BigInt(session.s3PartSize!)
  const next = start + size < session.sizeBytes ? start + size : session.sizeBytes
  if (start % size !== 0n || end + 1n !== next) {
    throw new HttpError(400, 'INVALID_CONTENT_RANGE', 'Send exactly one aligned multipart chunk.')
  }
  const length = next - start
  if (req.headers['content-length'] !== String(length)) {
    throw new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Content-Length must match the requested multipart chunk.')
  }
  if (start < session.s3Offset) return progress(session)
  if (start > session.s3Offset) return { ...progress(session), code: 'UPLOAD_OFFSET_MISMATCH' }
  if (!session.s3UploadId && !freshBusy(session)) throw expiredError()
  const locked = await claim(session)
  if (!locked) {
    const latest = await reload(session)
    return latest.status === 'completed' || start < latest.s3Offset ? progress(latest) : { ...progress(latest), code: 'UPLOAD_SESSION_BUSY' }
  }
  let releaseLease = true
  try {
    const manifest = manifestOf(locked)
    return await withS3Upload(locked, async (config, client, abortSignal) => {
      if (finalPartRecorded(locked, manifest)) {
        releaseLease = false
        return finalize(locked, manifest, config, client, abortSignal)
      }
      const partNumber = Number(start / size) + 1
      const interrupt = new AbortController()
      const signal = AbortSignal.any([abortSignal, interrupt.signal])
      const bodyDone = finished(req, { cleanup: true, signal })
      // The HTTP parser enforces Content-Length. Sending the request stream
      // through the SDK uses backpressure instead of allocating an entire part.
      // Once bytes are sent, a lost connection does not prove S3 stopped
      // processing them. Preserve the lease until it expires on uncertainty.
      releaseLease = false
      const uploaded = client.send(new UploadPartCommand({
        Bucket: config.bucket, Key: manifest.key, UploadId: locked.s3UploadId!, PartNumber: partNumber,
        Body: req, ContentLength: Number(length),
      }), { abortSignal: signal })
      const [result] = await Promise.all([uploaded, bodyDone]).catch(error => {
        interrupt.abort()
        if (s3Error(error, 'NoSuchUpload')) throw expiredError()
        if (req.destroyed && !req.complete) throw new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Incomplete multipart chunk.')
        throw error
      })
      if (!result.ETag) throw upstreamError()
      const updated: Manifest = { ...manifest, etags: [...manifest.etags, result.ETag] }
      if (next < session.sizeBytes) {
        if (!await release(locked, next, updated)) throw busyError()
        releaseLease = false
        return progress({ ...locked, s3Offset: next })
      }
      // Persist the final ETag first, but advertise the final chunk's start until
      // the object and the File record are committed. Either GET or PUT can finish.
      const saved = await prisma.uploadSession.updateMany({ where: snapshot(locked), data: { s3Parts: updated } })
      if (!saved.count) throw busyError()
      const completed = await finalize(locked, updated, config, client, abortSignal)
      releaseLease = false
      return completed
    }, requestSignal)
  } finally {
    if (releaseLease) await release(locked).catch(() => undefined)
  }
}

export async function abortS3Multipart(session: UploadSession): Promise<'completed' | 'canceled'> {
  if (session.status === 'completed') return 'completed'
  const locked = await claim(session, true)
  if (!locked) {
    const latest = await prisma.uploadSession.findFirst({ where: scoped(session) })
    if (!latest) return 'canceled'
    if (latest.status === 'completed') return 'completed'
    throw busyError()
  }
  let done = false
  let providerPending = false
  try {
    if (locked.targetConnectedAccountId) {
      const manifest = manifestOf(locked)
      const completed = await withS3Upload(locked, async (config, client, signal) => {
        if (locked.s3UploadId) {
          providerPending = true
          await abortProviderUpload(client, config.bucket, manifest.key, locked.s3UploadId, signal)
          providerPending = false
          if (finalPartRecorded(locked, manifest) && await objectMatches(client, config.bucket, manifest.key, locked, signal)) {
            // Completion beat cancellation before the process could commit it.
            await publish(locked, config, manifest.key)
            return true
          }
        } else {
          providerPending = true
          await cleanUnknownUpload(client, config.bucket, manifest.key, signal)
          providerPending = false
        }
        return false
      })
      if (completed) { done = true; return 'completed' }
    } else {
      // Without credentials we cannot know whether completion won or abort the
      // provider-side multipart upload. Keep its recovery information.
      throw new HttpError(409, 'ACCOUNT_DISCONNECTED', 'Storage was disconnected.')
    }
    const deleted = await prisma.uploadSession.deleteMany({ where: snapshot(locked) })
    if (!deleted.count) throw busyError()
    done = true
    return 'canceled'
  } finally {
    // On provider/DB failure keep the original inactivity date so the expiry
    // worker can retry on its next sweep, not after another full upload TTL.
    if (!done && !providerPending) await prisma.uploadSession.updateMany({ where: snapshot(locked), data: { status: session.status, s3UpdatedAt: session.s3UpdatedAt } }).catch(() => undefined)
  }
}
