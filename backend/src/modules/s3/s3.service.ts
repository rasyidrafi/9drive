import { DeleteObjectCommand, GetObjectCommand, type GetObjectCommandOutput, HeadBucketCommand, ListObjectsV2Command, S3ServiceException } from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import type { ConnectedAccount, File } from '@prisma/client'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { prisma } from '../../config/prisma.js'
import { contentDisposition } from '../../utils/content-disposition.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import type { StreamFileOptions } from '../files/stream-options.js'
import { acquireS3Client, type S3BucketConfig, type S3Config } from './s3-pool.js'

export { acquireS3Client, createS3Client, MAX_POOLED_S3_CLIENTS, S3_CLIENT_IDLE_TTL_MS, type AcquiredS3Client } from './s3-pool.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
const ZERO_BYTES = 0n
const MAX_PROVIDER_FILE_ID_CHARACTERS = 191
const MAX_FILE_NAME_CHARACTERS = 180
const ASCII_CONTROL_END = 0x1f
const ASCII_DELETE = 0x7f

export async function getS3ConfigForAccount(accountId: string, userId?: string) {
  const owner = userId === undefined || userId === '' ? {} : { userId }
  return await prisma.s3StorageConfig.findFirstOrThrow({ where: { connectedAccountId: accountId, status: 'active', ...owner } })
}

export async function testS3Connection(config: S3BucketConfig) {
  const { client, release } = acquireS3Client(config)
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }))
  } finally {
    release()
  }
}

function safeFileName(name: string) {
  const sanitized = Array.from(name.replace(/[\\/]+/g, '-')).filter((character) => {
    const code = character.charCodeAt(0)
    return code > ASCII_CONTROL_END && code !== ASCII_DELETE
  }).join('')
  return sanitized === '' ? 'file' : sanitized
}

type S3ObjectKeyOptions = { userId: string; fileId: string; fileName: string }

export function buildS3ObjectKey(config: Pick<S3Config, 'prefix'>, { userId, fileId, fileName }: S3ObjectKeyOptions) {
  const parent = `${config.prefix.replace(/^\/+|\/+$/g, '')}/${userId}/${fileId}/`
  // WHY: File.providerFileId is VARCHAR(191), which counts Unicode characters rather than UTF-16 units.
  const nameLimit = MAX_PROVIDER_FILE_ID_CHARACTERS - Array.from(parent).length
  if (nameLimit < 1) throw new Error('The S3 key prefix is too long.')
  return parent + Array.from(safeFileName(fileName)).slice(0, Math.min(nameLimit, MAX_FILE_NAME_CHARACTERS)).join('')
}

type UploadS3ObjectOptions = { key: string; body: NodeJS.ReadableStream; mimeType: string }

export async function uploadS3Object(config: S3Config, { key, body, mimeType }: UploadS3ObjectOptions) {
  const { client, release } = acquireS3Client(config)
  try {
    await new Upload({
      client,
      params: { Bucket: config.bucket, Key: key, Body: body as Readable, ContentType: mimeType },
    }).done()
  } finally {
    release()
  }
}

export async function deleteS3Object(file: FileWithAccount) {
  const config = await getS3ConfigForAccount(file.connectedAccountId)
  const { client, release } = acquireS3Client(config)
  try {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }))
  } finally {
    release()
  }
}

export async function measureS3Quota(config: S3BucketConfig & Pick<S3Config, 'quotaBytes'>) {
  const { client, release } = acquireS3Client(config)
  let usedBytes = ZERO_BYTES
  try {
    let continuationToken: string | undefined
    do {
      const response = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, ContinuationToken: continuationToken }))
      for (const object of response.Contents ?? []) usedBytes += BigInt(object.Size ?? 0)
      continuationToken = response.NextContinuationToken
    } while (continuationToken !== undefined && continuationToken !== '')
  } finally {
    release()
  }

  return {
    totalBytes: config.quotaBytes,
    usedBytes,
    availableBytes: config.quotaBytes === null ? null : config.quotaBytes - usedBytes,
    lastSyncedAt: new Date(),
  }
}

export async function syncS3Quota(accountId: string) {
  const config = await getS3ConfigForAccount(accountId)
  const where = { connectedAccountId: accountId }
  const before = config.quotaBytes === null ? null : await prisma.storageAccount.findUnique({ where })
  const quota = await measureS3Quota(config)
  if (before) {
    /* WHY: Do not replace newer accounting with a LIST that started before another
       upload committed. Check counters as well as updatedAt (millisecond precision). */
    await prisma.storageAccount.updateMany({
      where: { ...where, updatedAt: before.updatedAt, totalBytes: before.totalBytes, usedBytes: before.usedBytes, availableBytes: before.availableBytes },
      data: quota,
    })
    return await prisma.storageAccount.findUniqueOrThrow({ where })
  }
  return await prisma.storageAccount.upsert({
    where,
    create: { connectedAccountId: accountId, ...quota },
    update: config.quotaBytes === null ? quota : {},
  })
}

type ObjectResponseContext = { file: FileWithAccount } & Pick<StreamFileOptions, 'res' | 'disposition'>

function setObjectHeaders(response: GetObjectCommandOutput, context: ObjectResponseContext & { contentRange: string | undefined }) {
  const { file, res, disposition, contentRange } = context
  // WHY: Filen can send HTTP 200 for a partial body with Content-Range.
  res.status(contentRange === undefined ? HTTP.OK : HTTP.PARTIAL_CONTENT)
  const inlinePdf = disposition === 'inline' && file.mimeType === 'application/pdf'
  res.setHeader('Content-Type', inlinePdf ? file.mimeType : response.ContentType ?? file.mimeType)
  res.setHeader('Accept-Ranges', 'bytes')
  if (disposition !== undefined) res.setHeader('Content-Disposition', contentDisposition(disposition, file.name))
  if (response.ContentLength !== undefined) res.setHeader('Content-Length', response.ContentLength.toString())
  if (contentRange !== undefined) res.setHeader('Content-Range', contentRange)
}

async function sendObjectResponse(response: GetObjectCommandOutput, context: ObjectResponseContext) {
  const { res } = context
  const body = response.Body as Readable | undefined
  if (res.destroyed) {
    body?.destroy()
    return
  }
  const contentRange = response.ContentRange === '' ? undefined : response.ContentRange
  if (response.$metadata.httpStatusCode === HTTP.PARTIAL_CONTENT && contentRange === undefined) {
    body?.destroy()
    throw new HttpError(HTTP.BAD_GATEWAY, 'S3_INVALID_RANGE_RESPONSE', 'The storage provider omitted the content range.')
  }

  setObjectHeaders(response, { ...context, contentRange })
  if (body) await pipeline(body, res)
  else res.end()
}

function isDisconnectedStream(error: unknown, signal: AbortSignal) {
  return signal.aborted && error instanceof Error && (error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')
}

export async function streamS3File(file: FileWithAccount, { range, res, disposition }: StreamFileOptions) {
  const config = await getS3ConfigForAccount(file.connectedAccountId)
  if (res.destroyed) return
  const { client, release } = acquireS3Client(config)
  const abort = new AbortController()
  const onClose = () => { if (!res.writableFinished) abort.abort() }
  res.once('close', onClose)

  try {
    const response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId, Range: range }), { abortSignal: abort.signal })
    await sendObjectResponse(response, { file, res, disposition })
  } catch (error) {
    if (isDisconnectedStream(error, abort.signal)) return
    if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === HTTP.RANGE_NOT_SATISFIABLE) {
      if (!res.headersSent) res.setHeader('Content-Range', `bytes */${file.sizeBytes}`)
      throw new HttpError(HTTP.RANGE_NOT_SATISFIABLE, 'S3_RANGE_NOT_SATISFIABLE', 'The requested range is not satisfiable.')
    }
    throw error
  } finally {
    res.off('close', onClose)
    release()
  }
}
