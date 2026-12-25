import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  UploadPartCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { ObjectInfo, Session, StorageContext } from './provider.js'
import { buildS3ObjectKey, createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

const CHUNK_SIZE = 16n * 1024n * 1024n
const MAX_PARTS = 10_000n

type S3Config = Awaited<ReturnType<typeof getS3ConfigForAccount>>

type Failure = {
  name?: string
  Code?: string
  code?: string
  $metadata?: { httpStatusCode?: number }
  $response?: { statusCode?: number }
  statusCode?: number
  status?: number
}

function failureStatus(error: unknown) {
  const failure = error as Failure | null
  return failure?.$metadata?.httpStatusCode ?? failure?.$response?.statusCode ?? failure?.statusCode ?? failure?.status
}

function failureName(error: unknown) {
  const failure = error as Failure | null
  return failure?.name ?? failure?.Code ?? failure?.code
}

function isNotFound(error: unknown) {
  const name = failureName(error)
  return failureStatus(error) === 404 || name === 'NotFound' || name === 'NoSuchKey' || name === 'NoSuchVersion'
}

function isNoSuchUpload(error: unknown) {
  return failureName(error) === 'NoSuchUpload' || failureStatus(error) === 404
}

function responseStatus(response: unknown) {
  return (response as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode
}

function assertSuccess(response: unknown, message: string) {
  const status = responseStatus(response)
  if (status === undefined || status < 400) return
  const error = new Error(message) as Error & { $metadata?: { httpStatusCode: number } }
  error.name = status === 404 ? 'NotFound' : status === 412 ? 'PreconditionFailed' : 'S3RequestFailed'
  error.$metadata = { httpStatusCode: status }
  throw error
}

function toReadable(body: unknown): Readable {
  if (body instanceof Readable) return body
  if (body && typeof (body as { getReader?: unknown }).getReader === 'function') {
    return Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>)
  }
  if (body && typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function') {
    return Readable.from(body as AsyncIterable<Uint8Array>)
  }
  if (body instanceof Uint8Array) return Readable.from([Buffer.from(body)])
  throw new Error('S3 returned an unreadable response body.')
}

function extensionForMime(mime: string) {
  if (mime === 'image/webp') return 'webp'
  if (mime === 'video/mp4') return 'mp4'
  return 'bin'
}

async function withS3<T>(file: StorageContext, work: (config: S3Config, client: S3Client) => Promise<T>): Promise<T> {
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  const client = createS3Client(config)
  try {
    return await work(config, client)
  } finally {
    client.destroy()
  }
}

async function headObject(client: S3Client, bucket: string, key: string): Promise<ObjectInfo | null> {
  try {
    const response = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    const status = responseStatus(response)
    if (status === 404) return null
    assertSuccess(response, 'The S3 object metadata could not be read.')
    if (response.ContentLength === undefined || !Number.isSafeInteger(response.ContentLength) || response.ContentLength < 0) {
      throw new Error('S3 returned an invalid object size.')
    }
    if (!response.ETag) throw new Error('S3 returned an object without an ETag.')
    const checksum = response.ChecksumSHA256 ?? response.ChecksumSHA512 ?? response.ChecksumSHA1 ?? response.ChecksumCRC64NVME ??
      response.ChecksumCRC32C ?? response.ChecksumCRC32 ?? response.ChecksumMD5 ?? response.ETag
    return {
      id: key,
      size: BigInt(response.ContentLength),
      mimeType: response.ContentType ?? '',
      checksum,
      etag: response.ETag,
    }
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

async function completedObject(client: S3Client, config: S3Config, key: string, total: bigint, mime: string) {
  try {
    const info = await headObject(client, config.bucket, key)
    if (!info || info.size !== total) return null
    if (info.mimeType && info.mimeType !== mime) return null
    return info
  } catch {
    // The caller retries with the original error when reconciliation is unavailable.
    return null
  }
}

export async function planId(file: StorageContext, mime: string): Promise<string> {
  if (!mime) throw new Error('A compression output MIME type is required.')
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  const nonce = randomUUID()
  const key = buildS3ObjectKey(config, file.userId, file.id, `.compression-${nonce}.${extensionForMime(mime)}`)
  if (!key.includes(nonce)) throw new Error('Insufficient S3 key space for a unique staging object.')
  return key
}

export async function begin(file: StorageContext, id: string, size: bigint, mime: string): Promise<Session> {
  if (!id) throw new Error('A planned S3 object key is required.')
  if (size <= 0n) throw new Error('A compression output must have a positive size.')
  if (!mime) throw new Error('A compression output MIME type is required.')
  return withS3(file, async (config, client) => {
    const result = await client.send(new CreateMultipartUploadCommand({
      Bucket: config.bucket,
      Key: id,
      ContentType: mime,
    }))
    assertSuccess(result, 'The S3 multipart upload could not be started.')
    if (!result.UploadId) throw new Error('S3 did not return a multipart upload ID.')
    return { id, upload: result.UploadId, offset: '0', parts: [] }
  })
}

export async function append(file: StorageContext, state: Session, chunk: Buffer, total: bigint, mime: string): Promise<Session> {
  if (!Buffer.isBuffer(chunk)) throw new Error('Compression chunks must be Buffers.')
  if (!mime) throw new Error('A compression output MIME type is required.')
  if (total <= 0n) throw new Error('A compression output must have a positive size.')
  if (total > CHUNK_SIZE * MAX_PARTS) throw new Error('The compression output exceeds the S3 multipart part limit.')
  if (!state.id || !state.upload) throw new Error('The compression upload session is incomplete.')
  if (!Array.isArray(state.parts)) throw new Error('The compression upload session has no part list.')
  if (!/^\d+$/.test(state.offset)) throw new Error('The compression upload offset is invalid.')
  const offset = BigInt(state.offset)
  if (offset > total) throw new Error('The compression upload offset exceeds the total size.')
  if (offset === total) return { ...state, parts: [...state.parts] }
  if (offset % CHUNK_SIZE !== 0n) throw new Error('The compression upload offset is not aligned to the chunk size.')
  const partNumber = Number(offset / CHUNK_SIZE) + 1
  if (BigInt(partNumber) > MAX_PARTS) throw new Error('The compression output exceeds the S3 multipart part limit.')
  if (state.parts.length !== partNumber - 1) throw new Error('The compression upload part list does not match the offset.')

  const remaining = total - offset
  const expectedLength = remaining < CHUNK_SIZE ? remaining : CHUNK_SIZE
  if (BigInt(chunk.length) !== expectedLength) {
    throw new Error(`Compression chunks must be 16 MiB (${CHUNK_SIZE} bytes) except the last chunk.`)
  }
  const last = offset + BigInt(chunk.length) === total

  return withS3(file, async (config, client) => {
    let uploadedEtag: string
    try {
      const result = await client.send(new UploadPartCommand({
        Bucket: config.bucket,
        Key: state.id,
        UploadId: state.upload,
        PartNumber: partNumber,
        Body: chunk,
        ContentLength: chunk.length,
      }))
      assertSuccess(result, 'The compression part could not be uploaded.')
      if (!result.ETag) throw new Error('S3 returned an uploaded part without an ETag.')
      uploadedEtag = result.ETag
    } catch (error) {
      if (isNoSuchUpload(error) || isNotFound(error)) {
        const reconciled = await completedObject(client, config, state.id, total, mime)
        if (reconciled) return { ...state, offset: String(total), parts: [...state.parts, reconciled.etag] }
      }
      throw error
    }

    const parts = [...state.parts, uploadedEtag]
    if (!last) return { ...state, offset: String(offset + BigInt(chunk.length)), parts }

    try {
      const result = await client.send(new CompleteMultipartUploadCommand({
        Bucket: config.bucket,
        Key: state.id,
        UploadId: state.upload,
        IfNoneMatch: '*',
        MultipartUpload: { Parts: parts.map((ETag, index) => ({ ETag, PartNumber: index + 1 })) },
      }))
      assertSuccess(result, 'The compression upload could not be completed.')
    } catch (error) {
      const reconciled = await completedObject(client, config, state.id, total, mime)
      if (!reconciled) throw error
    }
    return { ...state, offset: String(total), parts }
  })
}

export async function abort(file: StorageContext, state: Session): Promise<void> {
  if (!state.upload) return
  await withS3(file, async (config, client) => {
    try {
      const response = await client.send(new AbortMultipartUploadCommand({
        Bucket: config.bucket,
        Key: state.id,
        UploadId: state.upload,
      }))
      if (responseStatus(response) === 404) return
      assertSuccess(response, 'The S3 multipart upload could not be aborted.')
    } catch (error) {
      if (isNoSuchUpload(error) || isNotFound(error)) return
      throw error
    }
  })
}

export async function inspect(file: StorageContext, id: string): Promise<ObjectInfo | null> {
  return withS3(file, (config, client) => headObject(client, config.bucket, id))
}

export async function read(file: StorageContext, id: string, start: bigint, end: bigint, etag: string): Promise<Readable> {
  if (start < 0n || end < start) throw new Error('The requested S3 byte range is invalid.')
  if (!etag) throw new Error('A conditional S3 read requires an ETag.')
  const expectedLength = end - start + 1n
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  const client = createS3Client(config)
  try {
    const response = await client.send(new GetObjectCommand({
      Bucket: config.bucket,
      Key: id,
      Range: `bytes=${start}-${end}`,
      IfMatch: etag,
    }))
    assertSuccess(response, 'The S3 object could not be read.')
    if (response.ContentRange) {
      const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.ContentRange)
      if (!match || BigInt(match[1]) !== start || BigInt(match[2]) !== end) {
        throw new Error('S3 returned an unexpected byte range.')
      }
    }
    if (response.ContentLength !== undefined && BigInt(response.ContentLength) !== expectedLength) {
      throw new Error('S3 returned an unexpected content length.')
    }
    if (!response.Body) throw new Error('S3 returned an empty response body.')
    const body = toReadable(response.Body)
    let released = false
    const release = () => {
      if (released) return
      released = true
      client.destroy()
    }
    if (body.readableEnded || body.destroyed) release()
    else {
      body.once('end', release)
      body.once('close', release)
      body.once('error', release)
    }
    return body
  } catch (error) {
    client.destroy()
    throw error
  }
}

export async function remove(file: StorageContext, id: string, etag: string): Promise<void> {
  if (!etag) throw new Error('A conditional S3 delete requires an ETag.')
  await withS3(file, async (config, client) => {
    try {
      const response = await client.send(new DeleteObjectCommand({
        Bucket: config.bucket,
        Key: id,
        IfMatch: etag,
      }))
      if (responseStatus(response) === 404) return
      assertSuccess(response, 'The S3 object could not be deleted.')
    } catch (error) {
      if (isNotFound(error)) return
      throw error
    }
  })
}

export async function promote(_file: StorageContext, _id: string, _name: string, _etag: string): Promise<void> {
  // S3 keys are immutable; publication commits the existing output key in the database.
}
