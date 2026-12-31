import { createHash, randomUUID } from 'node:crypto'
import { CreateMultipartUploadCommand, type S3Client } from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { acquireS3Client, buildS3ObjectKey, getS3ConfigForAccount } from '../s3/s3.service.js'
import { S3_UPLOAD_SESSION_METADATA_KEY } from './publication.js'
import { abortProviderUpload, OPERATION_MS } from './s3-multipart-provider.js'
import { reserveSpace } from './s3-multipart-space.js'
import {
  busyError,
  expiredError,
  hasUploadId,
  initReceipt,
  isActiveMultipart,
  nextTimestamp,
  partSizeOf,
  retireMultipartSession,
  scoped,
  snapshot,
  upstreamError,
} from './s3-multipart-state.js'
import type { UploadSessionInput } from './upload-admission.js'
import { UPLOAD_CANCEL_PENDING, UPLOAD_EXPIRY_MS } from './upload-state.js'

const MiB = 1_048_576n
const MAX_PARTS = 10_000n
// WHY: Some S3-compatible providers still enforce the traditional 5 TiB object limit.
const MAX_SIZE_BYTES = 5_497_558_138_880n
const MIN_PART_SIZE_MIB = 8n
const INIT_CLEANUP_MS = 30_000
const DEFINITIVE_CREATE_REJECTIONS: readonly number[] = [
  HTTP.BAD_REQUEST,
  HTTP.UNAUTHORIZED,
  HTTP.FORBIDDEN,
  HTTP.NOT_FOUND,
]

type FailedCreate = { bucket: string; key: string; uploadId: string | undefined; error: unknown }
type InitData = UploadSessionInput & { allowDuplicate?: boolean }
export type MultipartInitRequest = { id: string; requestFingerprint: string }

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function multipartRequestSessionId(userId: string, requestId: string) {
  // WHY: Scope the key to its owner and don't let callers choose arbitrary File IDs/S3 object keys.
  const hex = digest(['9drive-multipart-session', userId, requestId])
  return hex.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-8$3-8$4-$5')
}

export function multipartInitRequest(data: InitData, { requestId, targetAccountId }: {
  requestId: string; targetAccountId: string | null
}): MultipartInitRequest {
  return {
    id: multipartRequestSessionId(data.userId, requestId),
    requestFingerprint: digest([
      data.folderId, targetAccountId, data.fileName, data.mimeType,
      String(data.sizeBytes), data.expectedSha256, data.allowDuplicate === true,
    ]),
  }
}

export async function replayMultipartInit(userId: string, request: MultipartInitRequest | undefined) {
  if (!request) return null
  const session = await prisma.uploadSession.findFirst({ where: { id: request.id, userId } })
  if (!session) return null
  if (initReceipt(session)?.requestFingerprint !== request.requestFingerprint)
    throw new HttpError(HTTP.CONFLICT, 'UPLOAD_REQUEST_CONFLICT', 'This upload request key was already used with different parameters.')
  return replayResponse(session)
}

function replayResponse(session: UploadSession) {
  if (session.status === 'completed') return initResponse(session)
  if (!isActiveMultipart(session)) throw expiredError()
  if (session.cancelRequestedAt)
    throw new HttpError(HTTP.CONFLICT, UPLOAD_CANCEL_PENDING, 'Cancellation is pending provider confirmation.')
  if ((session.s3UpdatedAt?.getTime() ?? 0) < Date.now() - UPLOAD_EXPIRY_MS) throw expiredError()
  if (!hasUploadId(session.s3UploadId)) throw busyError()
  return initResponse(session)
}

function initResponse(session: UploadSession) {
  // WHY: Upload size is capped below the largest safe JavaScript integer; preserve the numeric init offset.
  return { provider: 's3' as const, sessionId: session.id, partSize: partSizeOf(session), offset: Number(session.s3Offset) }
}

export function s3MultipartPartSize(size: bigint) {
  if (size > MAX_SIZE_BYTES)
    throw new HttpError(
      HTTP.BAD_REQUEST,
      'UPLOAD_TOO_LARGE',
      'File exceeds the supported S3 object size.',
    )
  // WHY: Round up in whole MiB to stay within the provider's part limit.
  const bytesPerMiBOfPartSize = MAX_PARTS * MiB
  const units = (size + bytesPerMiBOfPartSize - BigInt(1)) / bytesPerMiBOfPartSize
  return Number((units > MIN_PART_SIZE_MIB ? units : MIN_PART_SIZE_MIB) * MiB)
}

function wasCreateRejected(error: unknown) {
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode
  return status !== undefined && DEFINITIVE_CREATE_REJECTIONS.includes(status)
}

function isUncommittedCreate(current: UploadSession, original: UploadSession) {
  return current.status === 's3_busy' && current.s3UploadId === null &&
    current.s3UpdatedAt?.getTime() === original.s3UpdatedAt?.getTime()
}

async function cleanupFailedInit(
  session: UploadSession,
  { client, bucket, key, uploadId, error }: FailedCreate & { client: S3Client },
) {
  // WHY: An empty listing before the lease expires cannot rule out a late Create. The sweeper owns this lookup.
  if (!hasUploadId(uploadId) && !wasCreateRejected(error)) return
  // WHY: A lost DB acknowledgement must not abort an upload whose ID was committed.
  const current = await prisma.uploadSession
    .findFirst({ where: scoped(session) })
    .catch(() => undefined)
  if (current === undefined || (current !== null && !isUncommittedCreate(current, session))) return
  if (hasUploadId(uploadId))
    await abortProviderUpload(client, { bucket, key, uploadId, abortSignal: AbortSignal.timeout(INIT_CLEANUP_MS) })
  if (current !== null) await retireMultipartSession(current, { retainRequest: current.cancelRequestedAt !== null })
}

export async function initS3Multipart({ request, ...data }: InitData & { request?: MultipartInitRequest }, accountId: string) {
  const partSize = s3MultipartPartSize(data.sizeBytes)
  const config = await getS3ConfigForAccount(accountId, data.userId)
  const id = request?.id ?? randomUUID()
  const key = buildS3ObjectKey(config, { userId: data.userId, fileId: id, fileName: data.fileName })
  let session: UploadSession
  try {
    session = await reserveMultipartSession(data, { accountId, id, key, partSize, request })
  } catch (error) {
    // WHY: Another init may win admission (even on another account), or commit before losing its DB reply.
    const replay = await replayMultipartInit(data.userId, request)
    if (replay) return replay
    throw error
  }
  return await createProviderUpload(session, { config, key })
}

async function reserveMultipartSession(
  { allowDuplicate, ...data }: InitData,
  {
    accountId,
    id,
    key,
    partSize,
    request,
  }: { accountId: string; id: string; key: string; partSize: number; request: MultipartInitRequest | undefined },
) {
  const admission = { ...data, allowDuplicate }
  return await reserveSpace({ accountId, size: data.sizeBytes, admission }, (tx) =>
    tx.uploadSession.create({
      data: {
        ...data,
        id,
        targetConnectedAccountId: accountId,
        status: 's3_busy',
        s3PartSize: partSize,
        s3Parts: { key, etags: [], checksums: [], ...(request && { requestFingerprint: request.requestFingerprint }) },
        s3UpdatedAt: new Date(),
      },
    }),
  )
}

async function createProviderUpload(
  session: UploadSession,
  {
    config,
    key,
  }: { config: Awaited<ReturnType<typeof getS3ConfigForAccount>>; key: string },
) {
  let provider: ReturnType<typeof acquireS3Client> | undefined
  let uploadId: string | undefined
  try {
    const remainingMs = (session.s3UpdatedAt?.getTime() ?? 0) + OPERATION_MS - Date.now()
    if (remainingMs <= 0) throw expiredError()
    const abortSignal = AbortSignal.timeout(remainingMs)
    // WHY: Create is not idempotent; recover a lost response by unique key instead of retrying.
    provider = acquireS3Client(config, { maxAttempts: 1 })
    const result = await provider.client.send(
      new CreateMultipartUploadCommand({
        Bucket: config.bucket,
        Key: key,
        ContentType: session.mimeType,
        ChecksumAlgorithm: 'SHA256',
        Metadata: { [S3_UPLOAD_SESSION_METADATA_KEY]: session.id },
      }),
      { abortSignal },
    )
    uploadId = result.UploadId
    if (!hasUploadId(uploadId)) throw upstreamError()
    const { count } = await prisma.uploadSession.updateMany({
      where: snapshot(session),
      data: {
        s3UploadId: uploadId,
        status: 's3_multipart',
        s3UpdatedAt: nextTimestamp(session.s3UpdatedAt),
      },
    })
    if (!count) throw expiredError()
    return initResponse(session)
  } catch (error) {
    const cleanup = provider
      ? cleanupFailedInit(session, { client: provider.client, bucket: config.bucket, key, uploadId, error })
      : retireMultipartSession(session, { retainRequest: false })
    await cleanup.catch(() => undefined)
    throw upstreamError()
  } finally {
    provider?.release()
  }
}
