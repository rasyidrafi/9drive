import { HTTP } from '../../utils/http-status.js'
import { HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import type { Request } from 'express'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { prisma } from '../../config/prisma.js'
import { matchesUploadedObject, S3_UPLOAD_SESSION_METADATA_KEY, UPLOAD_MEDIA_PRIORITY, resumablePublication } from './publication.js'
import { createAuditLog } from '../../utils/audit.js'
import { HttpError } from '../../utils/http-error.js'
import { buildS3ObjectKey, acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { recordS3Usage, reserveS3Space } from './s3-multipart.js'
import { uploadCaptureFields, uploadMimeType } from './upload-media.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'
import { enqueueInTransaction } from '../media/queue.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'
import { enqueueRecoveryInTransaction, recoveryEnabled } from '../recovery/job.js'

const OPERATION_MS = 600_000
const INLINE_CAPTURE_LIMIT_BYTES = 16_777_216n
const FORMAT_PREFIX_BYTES = 16
const busy = () => new HttpError(HTTP.CONFLICT, 'UPLOAD_SESSION_BUSY', 'This upload is busy. Retry or query status.')
const snapshot = (session: UploadSession) => ({ id: session.id, userId: session.userId, status: session.status, s3UpdatedAt: session.s3UpdatedAt })
const nextTimestamp = (session: UploadSession) => new Date(Math.max(Date.now(), (session.s3UpdatedAt?.getTime() ?? 0) + 1))
type Config = Awaited<ReturnType<typeof getS3ConfigForAccount>>

function isClaimable(session: UploadSession, reserve: boolean) {
  if (!['s3_ready', 's3_sending'].includes(session.status)) return false
  if (reserve && session.cancelRequestedAt) return false
  return session.status !== 's3_sending' || (session.s3UpdatedAt?.getTime() ?? 0) <= Date.now() - UPLOAD_LEASE_MS
}

async function claim(session: UploadSession, { config, reserve }: { config: Config; reserve: boolean }) {
  if (!isClaimable(session, reserve)) return null
  const timestamp = nextTimestamp(session)
  const where = { ...snapshot(session), cancelRequestedAt: session.cancelRequestedAt ?? null }
  const write = () => prisma.uploadSession.updateMany({ where, data: { status: 's3_sending', s3UpdatedAt: timestamp } })
  const result = reserve && session.status === 's3_ready'
    ? await reserveS3Space({ accountId: config.connectedAccountId, quota: config.quotaBytes, size: session.sizeBytes }, tx => tx.uploadSession.updateMany({
      where, data: { status: 's3_sending', s3UpdatedAt: timestamp },
    }))
    : await write()
  return result.count ? { ...session, status: 's3_sending', s3UpdatedAt: timestamp } : null
}

type Publication = { config: Config; key: string; mimeType: string; capture?: Awaited<ReturnType<typeof uploadCaptureFields>> }

async function publish(session: UploadSession, { config, key, mimeType, capture = {} }: Publication) {
  const file = await prisma.$transaction(async tx => {
    // WHY: Lock storage first to match quota admission order.
    await recordS3Usage(tx, { accountId: config.connectedAccountId, quota: config.quotaBytes, size: session.sizeBytes })
    const updated = await tx.uploadSession.updateMany({
      where: snapshot(session), data: { status: 'completed', completedAt: new Date(), cancelRequestedAt: null },
    })
    if (!updated.count) throw busy()
    const folderId = session.folderId
    const folder = typeof folderId === 'string' && folderId !== '' ? await tx.folder.findFirst({ where: { id: folderId, userId: session.userId, deletedAt: null }, select: { id: true } }) : null
    const file = await tx.file.create({ data: {
      ...capture, ...await resumablePublication(tx, session), id: session.id, userId: session.userId, folderId: folder?.id ?? null,
      connectedAccountId: config.connectedAccountId, provider: 's3', providerFileId: key,
      name: session.fileName, mimeType, sizeBytes: session.sizeBytes,
    } })
    await enqueueInTransaction(tx, { file, priority: UPLOAD_MEDIA_PRIORITY })
    await enqueueAutomaticInTransaction(tx, file)
    await enqueueRecoveryInTransaction(tx, { file, enabled: recoveryEnabled() })
    return file
  })
  await createAuditLog(session.userId, { action: 'UPLOAD_FILE', entityType: 'file', entityId: file.id, metadata: { name: file.name, size: String(file.sizeBytes) } })
  return file
}

async function head(client: S3Client, { bucket, session, key, signal }: { bucket: string; session: UploadSession; key: string; signal: AbortSignal }) {
  try {
    const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal })
    if (!matchesUploadedObject(object, session)) {
      throw new HttpError(HTTP.CONFLICT, 'UPLOAD_OBJECT_MISMATCH', 'Cannot confirm the uploaded object.')
    }
    return object
  } catch (error) {
    const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } }
    if (failure.name === 'NotFound' || failure.name === 'NoSuchKey' || failure.$metadata?.httpStatusCode === HTTP.NOT_FOUND) return null
    throw error
  }
}

async function configFor(session: UploadSession) {
  if (typeof session.targetConnectedAccountId !== 'string' || session.targetConnectedAccountId === '') throw new HttpError(HTTP.CONFLICT, 'ACCOUNT_DISCONNECTED', 'Storage was disconnected.')
  return await getS3ConfigForAccount(session.targetConnectedAccountId, session.userId)
}

type Recovery = 'completed' | 'canceled' | 'uploading'

async function recoveryAfterRace(session: UploadSession, cancel: boolean): Promise<Recovery> {
  const latest = await prisma.uploadSession.findFirst({ where: { id: session.id, userId: session.userId } })
  if (!latest) return 'canceled'
  if (latest.status === 'completed') return 'completed'
  if (!cancel && latest.status === 's3_sending') return 'uploading'
  throw busy()
}

async function recoverLocked(locked: UploadSession, { config, cancel }: { config: Config; cancel: boolean }): Promise<Recovery> {
  const key = buildS3ObjectKey(config, { userId: locked.userId, fileId: locked.id, fileName: locked.fileName })
  const { client, release } = acquireS3Client(config)
  try {
    const object = await head(client, { bucket: config.bucket, session: locked, key, signal: AbortSignal.timeout(OPERATION_MS) })
    if (object) {
      const mimeType = object.ContentType === '' ? locked.mimeType : object.ContentType ?? locked.mimeType
      await publish(locked, { config, key, mimeType })
      return 'completed'
    }
    const where = snapshot(locked)
    const result = cancel
      ? await prisma.uploadSession.deleteMany({ where })
      : await prisma.uploadSession.updateMany({ where, data: { status: 's3_ready' } })
    if (!result.count) throw busy()
    return cancel ? 'canceled' : 'uploading'
  } finally {
    release()
  }
}

// DESIGN: Reconcile a possibly accepted PUT before cancel or reuse; completion wins without deleting the object.
export async function recoverS3Session(session: UploadSession, cancel: boolean): Promise<Recovery> {
  if (session.status === 'completed') return 'completed'
  // WHY: A never-started session cannot have sent a PUT and needs no provider access.
  if (cancel && session.status === 's3_ready' && !session.s3UpdatedAt) {
    const deleted = await prisma.uploadSession.deleteMany({ where: snapshot(session) })
    return deleted.count ? 'canceled' : await recoveryAfterRace(session, cancel)
  }
  const config = await configFor(session)
  const locked = await claim(session, { config, reserve: false })
  if (!locked) return await recoveryAfterRace(session, cancel)
  try {
    return await recoverLocked(locked, { config, cancel })
  } catch (error) {
    // WHY: Failed HEAD does not prove absence; restore the previous state for recovery.
    await prisma.uploadSession.updateMany({ where: snapshot(locked), data: { status: session.status, s3UpdatedAt: session.s3UpdatedAt } }).catch(() => undefined)
    throw error
  }
}

function shouldInspectUpload({ sizeBytes, mimeType }: UploadSession) {
  return sizeBytes <= INLINE_CAPTURE_LIMIT_BYTES && (mimeType.startsWith('image/') || mimeType === 'application/octet-stream')
}

async function prepareS3Body(req: Request, { sizeBytes, mimeType }: UploadSession) {
  const source: AsyncIterator<unknown> = req.iterator({ destroyOnReturn: false })
  const size = Number(sizeBytes)
  let prefix: Buffer = Buffer.alloc(0)
  while (prefix.length < Math.min(size, FORMAT_PREFIX_BYTES)) {
    const next = await source.next()
    if (next.done === true) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH', 'Incomplete file.')
    if (!Buffer.isBuffer(next.value)) throw new Error('Expected a binary upload stream.')
    prefix = prefix.length ? Buffer.concat([prefix, next.value]) : next.value
  }
  const detectedMimeType = uploadMimeType(mimeType, prefix)
  const photo = detectedMimeType.startsWith('image/') ? Buffer.allocUnsafe(size) : undefined
  const body = Readable.from(boundedUpload(source, { prefix, size, photo }), { objectMode: false })
  return { body, mimeType: detectedMimeType, photo }
}

async function* boundedUpload(source: AsyncIterator<unknown>, { prefix, size, photo }: { prefix: Buffer; size: number; photo: Buffer | undefined }) {
  let received = 0
  for (let chunk = prefix; ; ) {
    if (received + chunk.length > size) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH', 'Excess upload bytes.')
    if (photo) chunk.copy(photo, received)
    received += chunk.length
    yield chunk
    const next = await source.next()
    if (next.done === true) break
    if (!Buffer.isBuffer(next.value)) throw new Error('Expected a binary upload stream.')
    chunk = next.value
  }
  if (received !== size) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH', 'Incomplete file.')
}

type PutAttempt = { sent: boolean; settled: boolean }

async function sendSessionPut(session: UploadSession, { req, config, key, inputSignal, expiresAt, attempt }: {
  req: Request; config: Config; key: string; inputSignal: AbortSignal; expiresAt: number; attempt: PutAttempt
}) {
  if (inputSignal.aborted || expiresAt <= Date.now()) throw busy()
  const prepared = shouldInspectUpload(session)
    ? await prepareS3Body(req, session)
    : { body: req, mimeType: session.mimeType, photo: undefined }
  const { body, mimeType } = prepared
  const { client, release } = acquireS3Client(config)
  const interrupt = new AbortController()
  const signal = AbortSignal.any([inputSignal, interrupt.signal])
  try {
    if (signal.aborted || expiresAt <= Date.now()) throw busy()
    const bodyDone = finished(body, { cleanup: true, signal })
    attempt.sent = true
    await Promise.all([client.send(new PutObjectCommand({
      Bucket: config.bucket, Key: key, Body: body, ContentType: mimeType,
      ContentLength: Number(session.sizeBytes), Metadata: { [S3_UPLOAD_SESSION_METADATA_KEY]: session.id },
    }), { abortSignal: signal }), bodyDone]).catch(error => { interrupt.abort(); throw error })
    attempt.settled = true
    return prepared
  } finally {
    release()
  }
}

async function releaseFailedPut(locked: UploadSession, { sent, settled }: PutAttempt) {
  const where = snapshot(locked)
  // WHY: Retain the lease only for an ambiguous PUT; a settled PUT can be recovered by HEAD immediately.
  if (!sent) await prisma.uploadSession.updateMany({ where, data: { status: 's3_ready', s3UpdatedAt: null } }).catch(() => undefined)
  else if (settled) await prisma.uploadSession.updateMany({ where, data: { s3UpdatedAt: new Date(0) } }).catch(() => undefined)
}

// DESIGN: The persisted lease fences concurrent PUT and DELETE against a fixed-length upload.
export async function receiveS3Session(
  req: Request,
  { session, accountId, requestSignal }: { session: UploadSession; accountId: string; requestSignal?: AbortSignal },
) {
  const { userId, sizeBytes, folderId } = session
  if (req.headers['content-length'] !== String(sizeBytes)) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH', 'Send the complete file with its original length.')
  const config = await getS3ConfigForAccount(accountId, userId)
  if (typeof folderId === 'string' && folderId !== '') await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId, deletedAt: null } })
  if (session.status !== 's3_ready') throw busy()
  const locked = await claim(session, { config, reserve: true })
  if (!locked) throw busy()
  const expiresAt = locked.s3UpdatedAt.getTime() + OPERATION_MS
  const deadline = AbortSignal.timeout(Math.max(1, expiresAt - Date.now()))
  const inputSignal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline
  const abortInput = () => { if (!req.destroyed) req.destroy(new Error('Upload request interrupted.')) }
  inputSignal.addEventListener('abort', abortInput, { once: true })
  const attempt = { sent: false, settled: false }
  return await publishSessionPut(locked, { req, config, inputSignal, expiresAt, attempt, abortInput })
}

async function publishSessionPut(locked: UploadSession, { abortInput, ...options }: Omit<Parameters<typeof sendSessionPut>[1], 'key'> & { abortInput: () => void }) {
  const stopListening = () => options.inputSignal.removeEventListener('abort', abortInput)
  try {
    const { userId, id, fileName } = locked
    const key = buildS3ObjectKey(options.config, { userId, fileId: id, fileName })
    const { mimeType, photo } = await sendSessionPut(locked, { ...options, key })
    const capture = photo ? await uploadCaptureFields(mimeType, photo) : {}
    return await publish(locked, { config: options.config, key, mimeType, capture })
  } catch (error) {
    stopListening()
    await releaseFailedPut(locked, options.attempt)
    throw error
  } finally {
    stopListening()
  }
}
