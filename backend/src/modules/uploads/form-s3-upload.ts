import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, ListMultipartUploadsCommand, UploadPartCommand, type S3Client,
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import type { S3StorageConfig } from '@prisma/client'
import { Readable } from 'node:stream'
import { createS3Client } from '../s3/s3.service.js'
import { HttpError } from '../../utils/http-error.js'

const mib = 1024n * 1024n
const inlineLimit = 16n * mib
const maxObjectSize = 5n * 1024n * 1024n * mib

export async function deleteFormS3Object(config: S3StorageConfig, key: string) {
  const client = createS3Client(config)
  try {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }))
  } finally {
    client.destroy()
  }
}

export async function uploadFormS3Object(config: S3StorageConfig, key: string, body: Readable, mimeType: string, size: bigint, signal: AbortSignal) {
  if (size > maxObjectSize) throw new HttpError(400, 'UPLOAD_TOO_LARGE', 'File exceeds the supported S3 object size.')
  if (size > inlineLimit) return uploadStreamingMultipart(config, key, body, mimeType, size, signal)

  const client = createS3Client(config)
  const send = client.send.bind(client)
  // Upload does not pass its abort signal to in-flight SDK requests. Pass the
  // request signal ourselves, except when aborting an already-created MPU.
  client.send = ((command: unknown) => send(command as never, command instanceof AbortMultipartUploadCommand ? {} : { abortSignal: signal })) as typeof client.send
  try {
    signal.throwIfAborted()
    // One part at a time both bounds memory and makes a provider failure stop
    // reading immediately. Supplying length lets lib-storage size its parts.
    await new Upload({ client, queueSize: 1, params: {
      Bucket: config.bucket, Key: key, Body: body, ContentType: mimeType, ContentLength: Number(size),
    } }).done()
  } finally {
    client.destroy()
  }
}

// lib-storage buffers entire multipart parts, whose minimum size increases with
// object size. Stream fixed-length parts directly instead, keeping memory
// bounded even for large configured upload limits and S3's 10,000-part limit.
async function uploadStreamingMultipart(config: S3StorageConfig, key: string, body: Readable, mimeType: string, size: bigint, signal: AbortSignal) {
  const client = createS3Client(config, { maxAttempts: 1 }) // stream bodies cannot be replayed for a retry
  const abort = new AbortController()
  const onAbort = () => abort.abort(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  let uploadId: string | undefined
  let createStarted = false
  let part: Readable | undefined
  try {
    abort.signal.throwIfAborted()
    createStarted = true
    const created = await client.send(new CreateMultipartUploadCommand({ Bucket: config.bucket, Key: key, ContentType: mimeType }), { abortSignal: abort.signal })
    uploadId = created.UploadId
    if (!uploadId) throw new Error('Storage provider did not return an upload ID.')

    const units = (size + 10_000n * mib - 1n) / (10_000n * mib)
    const partSize = (units > 8n ? units : 8n) * mib
    const iterator = body.iterator({ destroyOnReturn: false })
    let pending: Buffer | undefined
    let offset = 0
    const parts: Array<{ PartNumber: number; ETag: string }> = []
    for (let remaining = size, number = 1; remaining > 0n; number++) {
      const length = Number(remaining < partSize ? remaining : partSize)
      part = Readable.from((async function* () {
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
      })(), { objectMode: false, highWaterMark: 64 * 1024 })
      // The SDK's HTTP handler pipes request bodies; abort explicitly if the
      // source fails so it cannot leave an incomplete request hanging.
      part.once('error', error => abort.abort(error))
      const uploaded = await client.send(new UploadPartCommand({
        Bucket: config.bucket, Key: key, UploadId: uploadId, PartNumber: number, Body: part, ContentLength: length,
      }), { abortSignal: abort.signal })
      if (!part.readableEnded) throw new Error('Storage provider did not consume the upload part.')
      if (!uploaded.ETag) throw new Error('Storage provider did not return a part ETag.')
      parts.push({ PartNumber: number, ETag: uploaded.ETag })
      remaining -= BigInt(length)
    }
    if (pending && offset !== pending.length) throw new Error('Upload stream exceeded the declared size.')
    const end = await iterator.next()
    if (!end.done) throw new Error('Upload stream exceeded the declared size.')
    abort.signal.throwIfAborted()
    await client.send(new CompleteMultipartUploadCommand({
      Bucket: config.bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts },
    }), { abortSignal: abort.signal })
    uploadId = undefined
  } catch (error) {
    part?.destroy()
    if (uploadId) {
      await client.send(new AbortMultipartUploadCommand({ Bucket: config.bucket, Key: key, UploadId: uploadId }))
        .catch(() => console.warn('[upload] multipart cleanup failed'))
    } else if (createStarted) {
      // A lost CreateMultipartUpload response can leave an MPU whose ID we
      // never received. This provisional file key is unique to this attempt.
      await abortUnknownMultipart(client, config.bucket, key).catch(() => console.warn('[upload] multipart cleanup failed'))
    }
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
    client.destroy()
  }
}

async function abortUnknownMultipart(client: S3Client, bucket: string, key: string) {
  let keyMarker: string | undefined
  let uploadIdMarker: string | undefined
  do {
    const previousKeyMarker = keyMarker
    const previousUploadIdMarker = uploadIdMarker
    const page = await client.send(new ListMultipartUploadsCommand({
      Bucket: bucket, Prefix: key, KeyMarker: keyMarker, UploadIdMarker: uploadIdMarker,
    }))
    for (const upload of page.Uploads ?? []) {
      if (upload.Key === key && upload.UploadId) {
        await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: upload.UploadId }))
      }
    }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
    uploadIdMarker = page.IsTruncated ? page.NextUploadIdMarker : undefined
    if (page.IsTruncated && !keyMarker && !uploadIdMarker) throw new Error('Storage provider omitted multipart listing markers.')
    if (page.IsTruncated && keyMarker === previousKeyMarker && uploadIdMarker === previousUploadIdMarker) throw new Error('Storage provider repeated multipart listing markers.')
  } while (keyMarker || uploadIdMarker)
}
