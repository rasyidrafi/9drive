import { HTTP } from '../../utils/http-status.js'
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, ListMultipartUploadsCommand, UploadPartCommand, type S3Client,
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import type { S3StorageConfig } from '@prisma/client'
import { Readable } from 'node:stream'
import { createS3Client } from '../s3/s3.service.js'
import { HttpError } from '../../utils/http-error.js'

const MIB_BYTES = 1_048_576n
const INLINE_LIMIT_BYTES = 16_777_216n
const MAX_OBJECT_BYTES = 5_497_558_138_880n
const MAX_PARTS = 10_000n
const MIN_PART_MIB = 8n
const PART_BUFFER_BYTES = 65_536

export async function deleteFormS3Object(config: S3StorageConfig, key: string) {
  const client = createS3Client(config)
  try {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }))
  } finally {
    client.destroy()
  }
}

export async function uploadFormS3Object(config: S3StorageConfig, options: StreamUpload) {
  const { key, body, mimeType, size, signal } = options
  if (size > MAX_OBJECT_BYTES) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_TOO_LARGE', 'File exceeds the supported S3 object size.')
  if (size > INLINE_LIMIT_BYTES) return await uploadStreamingMultipart(config, options)

  const client = createS3Client(config)
  const send = client.send.bind(client)
  // WHY: lib-storage does not propagate cancellation to in-flight SDK requests; cleanup must remain uncanceled.
  client.send = ((command: unknown) => send(command as never, command instanceof AbortMultipartUploadCommand ? {} : { abortSignal: signal })) as typeof client.send
  try {
    signal.throwIfAborted()
    // DESIGN: A single queued part bounds buffering and stops source reads on provider failure.
    await new Upload({ client, queueSize: 1, params: {
      Bucket: config.bucket, Key: key, Body: body, ContentType: mimeType, ContentLength: Number(size),
    } }).done()
  } finally {
    client.destroy()
  }
}

type ObjectTarget = { bucket: string; key: string }
type StreamUpload = { key: string; body: Readable; mimeType: string; size: bigint; signal: AbortSignal }

function hasValue(value: string | undefined): value is string {
  return value !== undefined && value !== ''
}

// DESIGN: Fixed-length streams avoid lib-storage buffering increasingly large parts.
function splitBody(body: Readable) {
  const iterator = body.iterator({ destroyOnReturn: false })
  let pending: Buffer | undefined
  let offset = 0
  return {
    part: (length: number) => Readable.from((async function* () {
      let left = length
      while (left) {
        if (!pending || offset === pending.length) {
          const next = await iterator.next()
          if (next.done) throw new Error('Upload stream ended before the declared size.')
          pending = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
          offset = 0
          if (!pending.length) continue
        }
        const count = Math.min(left, pending.length - offset)
        const chunk = pending.subarray(offset, offset + count)
        offset += count
        left -= count
        yield chunk
      }
    })(), { objectMode: false, highWaterMark: PART_BUFFER_BYTES }),
    assertEnd: async () => {
      if (pending && offset !== pending.length) throw new Error('Upload stream exceeded the declared size.')
      if (!(await iterator.next()).done) throw new Error('Upload stream exceeded the declared size.')
    },
  }
}

type StreamingParts = ObjectTarget & { body: Readable; size: bigint; uploadId: string; abort: AbortController }

async function sendParts(client: S3Client, { bucket, key, body, size, uploadId, abort }: StreamingParts) {
  const units = (size + MAX_PARTS * MIB_BYTES - BigInt(1)) / (MAX_PARTS * MIB_BYTES)
  const partSize = (units > MIN_PART_MIB ? units : MIN_PART_MIB) * MIB_BYTES
  const source = splitBody(body)
  const parts: Array<{ PartNumber: number; ETag: string }> = []
  for (let remaining = size, number = 1; remaining > BigInt(0); number++) {
    const length = Number(remaining < partSize ? remaining : partSize)
    const part = source.part(length)
    // WHY: The SDK pipes source streams; abort the HTTP request if its source fails.
    part.once('error', error => abort.abort(error))
    try {
      const uploaded = await client.send(new UploadPartCommand({
        Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: number, Body: part, ContentLength: length,
      }), { abortSignal: abort.signal })
      if (!part.readableEnded) throw new Error('Storage provider did not consume the upload part.')
      if (!hasValue(uploaded.ETag)) throw new Error('Storage provider did not return a part ETag.')
      parts.push({ PartNumber: number, ETag: uploaded.ETag })
    } catch (error) {
      part.destroy()
      throw error
    }
    remaining -= BigInt(length)
  }
  await source.assertEnd()
  return parts
}

async function uploadStreamingMultipart(config: S3StorageConfig, { key, body, mimeType, size, signal }: StreamUpload) {
  // WHY: In-flight stream bodies cannot be replayed for retries.
  const client = createS3Client(config, { maxAttempts: 1 })
  const abort = new AbortController()
  const onAbort = () => abort.abort(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  let uploadId: string | undefined
  let createStarted = false
  try {
    abort.signal.throwIfAborted()
    createStarted = true
    const created = await client.send(new CreateMultipartUploadCommand({ Bucket: config.bucket, Key: key, ContentType: mimeType }), { abortSignal: abort.signal })
    uploadId = created.UploadId
    if (!hasValue(uploadId)) throw new Error('Storage provider did not return an upload ID.')
    const parts = await sendParts(client, { bucket: config.bucket, key, body, size, uploadId, abort })
    abort.signal.throwIfAborted()
    await client.send(new CompleteMultipartUploadCommand({
      Bucket: config.bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts },
    }), { abortSignal: abort.signal })
  } catch (error) {
    if (createStarted) await cleanupStreamingMultipart(client, { bucket: config.bucket, key, uploadId }).catch(() => console.warn('[upload] multipart cleanup failed'))
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
    client.destroy()
  }
}

async function cleanupStreamingMultipart(client: S3Client, { bucket, key, uploadId }: ObjectTarget & { uploadId: string | undefined }) {
  if (hasValue(uploadId)) {
    await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
  } else {
    // WHY: A lost Create response leaves no upload ID, but the provisional key is unique.
    await abortUnknownMultipart(client, { bucket, key })
  }
}

type ListingMarkers = { KeyMarker?: string; UploadIdMarker?: string }

function nextMarkers(previous: ListingMarkers, next: ListingMarkers) {
  if (!hasValue(next.KeyMarker) && !hasValue(next.UploadIdMarker)) throw new Error('Storage provider omitted multipart listing markers.')
  if (next.KeyMarker === previous.KeyMarker && next.UploadIdMarker === previous.UploadIdMarker) throw new Error('Storage provider repeated multipart listing markers.')
  return next
}

async function abortUnknownMultipart(client: S3Client, { bucket, key }: ObjectTarget) {
  for (let markers: ListingMarkers = {}; ;) {
    const page = await client.send(new ListMultipartUploadsCommand({
      Bucket: bucket, Prefix: key, ...markers,
    }))
    for (const upload of page.Uploads ?? []) {
      if (upload.Key === key && hasValue(upload.UploadId)) {
        await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: upload.UploadId }))
      }
    }
    if (!page.IsTruncated) return
    markers = nextMarkers(markers, { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker })
  }
}
