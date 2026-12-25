import { HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import type { Request } from 'express'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { prisma } from '../../config/prisma.js'
import { uploadPublication } from './publication.js'
import { createAuditLog } from '../../utils/audit.js'
import { HttpError } from '../../utils/http-error.js'
import { buildS3ObjectKey, acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { recordS3Usage, reserveS3Space } from './s3-multipart.js'
import { uploadCaptureFields, uploadMimeType } from './upload-media.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'
import { enqueueInTransaction } from '../media/queue.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'

const OPERATION_MS = 10 * 60_000
const metadataKey = '9drive-upload-session'
const busy = () => new HttpError(409, 'UPLOAD_SESSION_BUSY', 'This upload is busy. Retry or query status.')
const snapshot = (session: UploadSession) => ({ id: session.id, userId: session.userId, status: session.status, s3UpdatedAt: session.s3UpdatedAt })
const nextTimestamp = (session: UploadSession) => new Date(Math.max(Date.now(), (session.s3UpdatedAt?.getTime() ?? 0) + 1))
type Config = Awaited<ReturnType<typeof getS3ConfigForAccount>>

async function claim(session: UploadSession, config: Config, reserve: boolean) {
  if (!['s3_ready', 's3_sending'].includes(session.status)) return null
  if (reserve && session.cancelRequestedAt) return null
  if (session.status === 's3_sending' && (session.s3UpdatedAt?.getTime() ?? 0) > Date.now() - UPLOAD_LEASE_MS) return null
  const timestamp = nextTimestamp(session)
  const where = { ...snapshot(session), cancelRequestedAt: session.cancelRequestedAt ?? null }
  const write = () => prisma.uploadSession.updateMany({ where, data: { status: 's3_sending', s3UpdatedAt: timestamp } })
  const result = reserve && session.status === 's3_ready'
    ? await reserveS3Space(config.connectedAccountId, config.quotaBytes, session.sizeBytes, tx => tx.uploadSession.updateMany({
      where, data: { status: 's3_sending', s3UpdatedAt: timestamp },
    }))
    : await write()
  return result.count ? { ...session, status: 's3_sending', s3UpdatedAt: timestamp } : null
}

async function publish(session: UploadSession, config: Config, key: string, mimeType: string, capture: Awaited<ReturnType<typeof uploadCaptureFields>> = {}) {
  const file = await prisma.$transaction(async tx => {
    // Lock storage first, as in quota admission and multipart publication.
    await recordS3Usage(tx, config.connectedAccountId, config.quotaBytes, session.sizeBytes)
    const updated = await tx.uploadSession.updateMany({
      where: snapshot(session), data: { status: 'completed', completedAt: new Date(), cancelRequestedAt: null },
    })
    if (!updated.count) throw busy()
    const folder = session.folderId ? await tx.folder.findFirst({ where: { id: session.folderId, userId: session.userId, deletedAt: null }, select: { id: true } }) : null
    const file = await tx.file.create({ data: {
      ...capture, ...await uploadPublication(tx), id: session.id, userId: session.userId, folderId: folder?.id ?? null,
      connectedAccountId: config.connectedAccountId, provider: 's3', providerFileId: key,
      name: session.fileName, mimeType, sizeBytes: session.sizeBytes,
    } })
    await enqueueInTransaction(tx, file, 50)
    await enqueueAutomaticInTransaction(tx, file)
    return file
  })
  await createAuditLog(session.userId, 'UPLOAD_FILE', 'file', file.id, { name: file.name, size: String(file.sizeBytes) })
  return file
}

async function head(client: S3Client, config: Config, session: UploadSession, key: string, signal: AbortSignal) {
  try {
    const object = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }), { abortSignal: signal })
    const marker = object.Metadata?.[metadataKey]
    if (marker !== session.id || object.ContentLength !== Number(session.sizeBytes)) {
      throw new HttpError(409, 'UPLOAD_OBJECT_MISMATCH', 'Cannot confirm the uploaded object.')
    }
    return object
  } catch (error) {
    const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } }
    if (failure.name === 'NotFound' || failure.name === 'NoSuchKey' || failure.$metadata?.httpStatusCode === 404) return null
    throw error
  }
}

async function configFor(session: UploadSession) {
  if (!session.targetConnectedAccountId) throw new HttpError(409, 'ACCOUNT_DISCONNECTED', 'Storage was disconnected.')
  return getS3ConfigForAccount(session.targetConnectedAccountId, session.userId)
}

// Reconcile an interrupted PUT before allowing cancellation or reuse. Never
// delete an object: once S3 accepted it, completion wins and is published.
export async function recoverS3Session(session: UploadSession, cancel: boolean): Promise<'completed' | 'canceled' | 'uploading'> {
  if (session.status === 'completed') return 'completed'
  // A new session cannot have sent a provider PUT. Avoid a lease and HEAD on
  // the overwhelmingly common cancel-before-start path.
  if (cancel && session.status === 's3_ready' && !session.s3UpdatedAt) {
    const deleted = await prisma.uploadSession.deleteMany({ where: snapshot(session) })
    if (deleted.count) return 'canceled'
    const latest = await prisma.uploadSession.findFirst({ where: { id: session.id, userId: session.userId } })
    if (!latest) return 'canceled'
    if (latest.status === 'completed') return 'completed'
    throw busy()
  }
  const config = await configFor(session)
  const locked = await claim(session, config, false)
  if (!locked) {
    const latest = await prisma.uploadSession.findFirst({ where: { id: session.id, userId: session.userId } })
    if (!latest) return 'canceled'
    if (latest.status === 'completed') return 'completed'
    if (!cancel && latest.status === 's3_sending') return 'uploading'
    throw busy()
  }
  const key = buildS3ObjectKey(config, locked.userId, locked.id, locked.fileName)
  const { client, release: releaseClient } = acquireS3Client(config)
  let done = false
  try {
    const object = await head(client, config, locked, key, AbortSignal.timeout(OPERATION_MS))
    if (object) {
      await publish(locked, config, key, object.ContentType || locked.mimeType)
      done = true
      return 'completed'
    }
    if (cancel) {
      const deleted = await prisma.uploadSession.deleteMany({ where: snapshot(locked) })
      if (!deleted.count) throw busy()
      done = true
      return 'canceled'
    }
    const released = await prisma.uploadSession.updateMany({ where: snapshot(locked), data: { status: 's3_ready' } })
    if (!released.count) throw busy()
    done = true
    return 'uploading'
  } finally {
    releaseClient()
    // A failed HEAD is not evidence that there is no committed object. Keep
    // the previous timestamp/state so another attempt can retry recovery.
    if (!done) await prisma.uploadSession.updateMany({ where: snapshot(locked), data: { status: session.status, s3UpdatedAt: session.s3UpdatedAt } }).catch(() => undefined)
  }
}

// A browser S3 session is one fixed-length PUT. No other PUT or DELETE can
// pass the persisted lease while it is in flight.
export async function receiveS3Session(req: Request, session: UploadSession, accountId: string, requestSignal?: AbortSignal) {
  const { userId, sizeBytes, folderId, fileName, id } = session
  if (req.headers['content-length'] !== String(sizeBytes)) throw new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Send the complete file with its original length.')
  const config = await getS3ConfigForAccount(accountId, userId)
  if (folderId) await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId, deletedAt: null } })
  if (session.status !== 's3_ready') throw busy()
  const locked = await claim(session, config, true)
  if (!locked) throw busy()
  const deadline = AbortSignal.timeout(Math.max(1, locked.s3UpdatedAt!.getTime() + OPERATION_MS - Date.now()))
  const inputSignal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline
  const abortInput = () => { if (!req.destroyed) req.destroy(new Error('Upload request interrupted.')) }
  inputSignal.addEventListener('abort', abortInput, { once: true })
  let sent = false
  let settled = false
  let finishedUpload = false
  try {
    if (inputSignal.aborted || locked.s3UpdatedAt!.getTime() + OPERATION_MS <= Date.now()) throw busy()
    let mimeType = session.mimeType
    let body: Readable = req
    let photo: Buffer | undefined
    if (sizeBytes <= 16n * 1024n * 1024n && (mimeType.startsWith('image/') || mimeType === 'application/octet-stream')) {
      // Read just enough to identify camera formats. Feed S3 while collecting
      // metadata bytes, instead of waiting for a second, full-buffer copy.
      const source = req.iterator({ destroyOnReturn: false })
      const size = Number(sizeBytes)
      let prefix = Buffer.alloc(0)
      while (prefix.length < Math.min(size, 16)) {
        const next = await source.next()
        if (next.done) throw new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Incomplete file.')
        prefix = prefix.length ? Buffer.concat([prefix, next.value]) : next.value
      }
      mimeType = uploadMimeType(mimeType, prefix)
      if (mimeType.startsWith('image/')) photo = Buffer.allocUnsafe(size)
      body = Readable.from((async function* () {
        let received = 0
        for (let chunk: Buffer = prefix; ; ) {
          if (received + chunk.length > size) throw new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Excess upload bytes.')
          if (photo) chunk.copy(photo, received)
          received += chunk.length
          yield chunk
          const next = await source.next()
          if (next.done) break
          chunk = next.value
        }
        if (received !== size) throw new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Incomplete file.')
      })(), { objectMode: false })
    }
    const { client, release: releaseClient } = acquireS3Client(config)
    const interrupt = new AbortController()
    const signal = AbortSignal.any([inputSignal, interrupt.signal])
    try {
      if (signal.aborted || locked.s3UpdatedAt!.getTime() + OPERATION_MS <= Date.now()) throw busy()
      const bodyDone = finished(body, { cleanup: true, signal })
      sent = true
      await Promise.all([client.send(new PutObjectCommand({
        Bucket: config.bucket, Key: buildS3ObjectKey(config, userId, id, fileName), Body: body, ContentType: mimeType,
        ContentLength: Number(sizeBytes), Metadata: { [metadataKey]: id },
      }), { abortSignal: signal }), bodyDone]).catch(error => { interrupt.abort(); throw error })
      settled = true
    } finally { releaseClient() }
    const capture = photo ? await uploadCaptureFields(mimeType, photo) : {}
    const file = await publish(locked, config, buildS3ObjectKey(config, userId, id, fileName), mimeType, capture)
    finishedUpload = true
    return file
  } finally {
    inputSignal.removeEventListener('abort', abortInput)
    // Before any provider request the session can be reused immediately. Once
    // sent, retain the lease on ambiguity; later HEAD recovers either outcome.
    if (!sent && !finishedUpload) await prisma.uploadSession.updateMany({ where: snapshot(locked), data: { status: 's3_ready', s3UpdatedAt: null } }).catch(() => undefined)
    else if (settled && !finishedUpload) {
      // The PUT is known to have settled; a failed DB commit can be recovered
      // immediately by HEAD without waiting for an ambiguous-write lease.
      await prisma.uploadSession.updateMany({ where: snapshot(locked), data: { s3UpdatedAt: new Date(0) } }).catch(() => undefined)
    }
  }
}
