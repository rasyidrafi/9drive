import { randomUUID } from 'node:crypto'
import { CreateMultipartUploadCommand, type S3Client } from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { acquireS3Client, buildS3ObjectKey, getS3ConfigForAccount } from '../s3/s3.service.js'
import { S3_UPLOAD_SESSION_METADATA_KEY } from './publication.js'
import { abortProviderUpload, cleanUnknownUpload, OPERATION_MS } from './s3-multipart-provider.js'
import { reserveSpace } from './s3-multipart-space.js'
import {
  expiredError,
  hasUploadId,
  nextTimestamp,
  scoped,
  snapshot,
  upstreamError,
} from './s3-multipart-state.js'
import type { UploadSessionInput } from './upload-admission.js'

const MiB = 1_048_576n
const MULTIPART_THRESHOLD_MIB = 16n
export const S3_MULTIPART_THRESHOLD = MULTIPART_THRESHOLD_MIB * MiB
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

async function reconcileFailedCreate(
  client: S3Client,
  { bucket, key, uploadId, error }: FailedCreate,
) {
  const abortSignal = AbortSignal.timeout(INIT_CLEANUP_MS)
  if (hasUploadId(uploadId)) {
    await abortProviderUpload(client, { bucket, key, uploadId, abortSignal })
    return true
  }
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode
  if (status !== undefined && DEFINITIVE_CREATE_REJECTIONS.includes(status)) return true
  await cleanUnknownUpload(client, { bucket, key, abortSignal })
  return false
}

async function cleanupFailedInit(
  session: UploadSession,
  { client, ...failure }: FailedCreate & { client: S3Client },
) {
  // WHY: A lost DB acknowledgement must not abort an upload whose ID was committed.
  const current = await prisma.uploadSession
    .findFirst({ where: scoped(session) })
    .catch(() => undefined)
  const unchanged =
    current?.status === 's3_busy' &&
    current.s3UploadId === null &&
    current.s3UpdatedAt?.getTime() === session.s3UpdatedAt?.getTime()
  if (current !== null && !unchanged) return
  // WHY: Keep the reservation for expiry if a late Create may outlive this cleanup.
  const certain = await reconcileFailedCreate(client, failure)
  if (certain) await prisma.uploadSession.deleteMany({ where: snapshot(session) })
}

type InitData = UploadSessionInput & { allowDuplicate?: boolean }

export async function initS3Multipart(data: InitData, accountId: string) {
  const partSize = s3MultipartPartSize(data.sizeBytes)
  const config = await getS3ConfigForAccount(accountId, data.userId)
  const id = randomUUID()
  const key = buildS3ObjectKey(config, { userId: data.userId, fileId: id, fileName: data.fileName })
  const session = await reserveMultipartSession(data, {
    accountId,
    quota: config.quotaBytes,
    id,
    key,
    partSize,
  })
  return await createProviderUpload(session, { config, key, partSize })
}

async function reserveMultipartSession(
  { allowDuplicate, ...data }: InitData,
  {
    accountId,
    quota,
    id,
    key,
    partSize,
  }: { accountId: string; quota: bigint | null; id: string; key: string; partSize: number },
) {
  const admission = { ...data, allowDuplicate }
  return await reserveSpace({ accountId, quota, size: data.sizeBytes, admission }, (tx) =>
    tx.uploadSession.create({
      data: {
        ...data,
        id,
        targetConnectedAccountId: accountId,
        status: 's3_busy',
        s3PartSize: partSize,
        s3Parts: { key, etags: [] },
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
    partSize,
  }: { config: Awaited<ReturnType<typeof getS3ConfigForAccount>>; key: string; partSize: number },
) {
  // WHY: Create is not idempotent; recover a lost response by unique key instead of retrying.
  const { client, release: releaseClient } = acquireS3Client(config, { maxAttempts: 1 })
  let uploadId: string | undefined
  try {
    const result = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: config.bucket,
        Key: key,
        ContentType: session.mimeType,
        Metadata: { [S3_UPLOAD_SESSION_METADATA_KEY]: session.id },
      }),
      { abortSignal: AbortSignal.timeout(OPERATION_MS) },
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
    return { provider: 's3' as const, sessionId: session.id, partSize, offset: 0 }
  } catch (error) {
    await cleanupFailedInit(session, { client, bucket: config.bucket, key, uploadId, error }).catch(
      () => undefined,
    )
    throw upstreamError()
  } finally {
    releaseClient()
  }
}
