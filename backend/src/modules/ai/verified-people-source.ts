import { isCurrentSourceCompressed, type MediaSource } from '../media/version.js'
import { isVideo } from './media-task-policy.js'
import { createHash, type Hash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { GetObjectCommand, type GetObjectCommandOutput } from '@aws-sdk/client-s3'
import type { File } from '@prisma/client'
import { abortable } from '../media-frames/abortable.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { unavailable } from './still-preview-source.js'
import { MAX_STILL_BYTES } from './still-preview-render.js'

const PRIVATE_FILE_MODE = 0o600
const MAX_DIGEST_VIDEO_BYTES = 268_435_456n
const MAX_STILL_BYTES_BIGINT = BigInt(MAX_STILL_BYTES)
const SHA256_PATTERN = /^[a-f\d]{64}$/i
const HTTP_OK_STATUS = 200
const ZERO_BYTES = 0n

type VerifiedSourceFile = Pick<File,
  'provider' | 'providerFileId' | 'connectedAccountId' | 'userId' | 'sizeBytes' | 'contentSha256'>
type VerifiedContent = { size: number; digest: string }
type TransformableBody = { transformToWebStream: () => WebReadableStream<Uint8Array> }
type DestroyableBody = { destroy: () => unknown }
type CancelableBody = { cancel: () => unknown }
type OpenedSource = { body: Readable; release: () => void }
type WriteOptions = { handle: FileHandle; bytes: Buffer; position: number }
type CopyOptions = {
  body: Readable
  handle?: FileHandle
  source: VerifiedContent
  signal: AbortSignal
}
type StageOptions = {
  body: Readable
  destination: string
  source: VerifiedContent
  signal: AbortSignal
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

function isTransformableBody(value: unknown): value is TransformableBody {
  return isObject(value) &&
    'transformToWebStream' in value &&
    typeof Reflect.get(value, 'transformToWebStream') === 'function'
}

function isWebReadableStream(value: unknown): value is WebReadableStream<Uint8Array> {
  return isObject(value) && 'getReader' in value && typeof Reflect.get(value, 'getReader') === 'function'
}

function isAsyncByteBody(value: unknown): value is AsyncIterable<Uint8Array> {
  return isObject(value) &&
    Symbol.asyncIterator in value &&
    typeof Reflect.get(value, Symbol.asyncIterator) === 'function'
}

function asReadable(body: unknown): Readable {
  if (body instanceof Readable) return body
  if (body instanceof Uint8Array) return Readable.from([Buffer.from(body)])
  if (isTransformableBody(body)) return asReadable(body.transformToWebStream())
  if (isWebReadableStream(body)) return Readable.fromWeb(body)
  if (isAsyncByteBody(body)) return Readable.from(body)
  throw unavailable()
}

function isDestroyableBody(value: unknown): value is DestroyableBody {
  return isObject(value) && 'destroy' in value && typeof Reflect.get(value, 'destroy') === 'function'
}

function isCancelableBody(value: unknown): value is CancelableBody {
  return isObject(value) && 'cancel' in value && typeof Reflect.get(value, 'cancel') === 'function'
}

function discardBody(body: unknown): void {
  try {
    if (isDestroyableBody(body)) body.destroy()
    else if (isCancelableBody(body)) void Promise.resolve(body.cancel()).catch(() => undefined)
  } catch {
    // WHY: Provider cleanup must not replace the original source error.
  }
}

function validateResponse(response: GetObjectCommandOutput, expectedSize: number): Readable {
  const encoding = response.ContentEncoding
  if (
    response.$metadata.httpStatusCode !== HTTP_OK_STATUS ||
    (response.ContentRange !== undefined && response.ContentRange !== '') ||
    (encoding !== undefined && encoding !== '' && encoding.toLowerCase() !== 'identity') ||
    (response.ContentLength !== undefined && response.ContentLength !== expectedSize)
  ) {
    discardBody(response.Body)
    throw unavailable()
  }
  try {
    return asReadable(response.Body)
  } catch {
    discardBody(response.Body)
    throw unavailable()
  }
}

function verifiedContent(file: VerifiedSourceFile, limit = MAX_STILL_BYTES_BIGINT): VerifiedContent | undefined {
  const { sizeBytes, contentSha256 } = file
  if (
    file.provider !== 's3' ||
    typeof sizeBytes !== 'bigint' ||
    sizeBytes <= ZERO_BYTES ||
    sizeBytes > limit ||
    !Number.isSafeInteger(Number(sizeBytes)) ||
    typeof contentSha256 !== 'string' ||
    !SHA256_PATTERN.test(contentSha256)
  ) return undefined
  return { size: Number(sizeBytes), digest: contentSha256.toLowerCase() }
}

async function writeAll({ handle, bytes, position }: WriteOptions): Promise<void> {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, position + offset)
    if (bytesWritten <= 0) throw unavailable()
    offset += bytesWritten
  }
}

function sourceBytes(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  throw unavailable()
}

async function writeSourceChunk(
  { handle, source, signal, progress }: CopyOptions & { progress: { hash: Hash; received: number } },
  chunk: unknown,
): Promise<void> {
  signal.throwIfAborted()
  const bytes = sourceBytes(chunk)
  if (progress.received + bytes.length > source.size) throw unavailable()
  if (handle) await writeAll({ handle, bytes, position: progress.received })
  progress.hash.update(bytes)
  progress.received += bytes.length
}

async function assertStagedFile(handle: FileHandle, source: VerifiedContent): Promise<void> {
  const info = await handle.stat()
  if (!info.isFile() || info.size !== source.size) throw unavailable()
}

async function copyVerifiedBody({ body, handle, source, signal }: CopyOptions): Promise<void> {
  const progress = { hash: createHash('sha256'), received: 0 }
  for await (const chunk of body) {
    await writeSourceChunk({ body, handle, source, signal, progress }, chunk)
  }
  signal.throwIfAborted()
  if (progress.received !== source.size || progress.hash.digest('hex') !== source.digest) throw unavailable()
  if (handle) await assertStagedFile(handle, source)
}

async function stageBody({ body, destination, source, signal }: StageOptions): Promise<void> {
  let handle: FileHandle | undefined
  let createdDestination = false
  let complete = false
  try {
    signal.throwIfAborted()
    handle = await open(
      destination,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    )
    createdDestination = true
    await copyVerifiedBody({ body, handle, source, signal })
    await handle.close()
    handle = undefined
    complete = true
  } catch {
    throw unavailable()
  } finally {
    if (handle) await handle.close().catch(() => undefined)
    if (!complete && createdDestination) await unlink(destination).catch(() => undefined)
  }
}

async function openVerifiedSource(
  file: VerifiedSourceFile,
  { expectedSize, signal }: { expectedSize: number; signal: AbortSignal },
): Promise<OpenedSource> {
  const config = await abortable(signal, () => getS3ConfigForAccount(file.connectedAccountId, file.userId))
  signal.throwIfAborted()
  const lease = acquireS3Client(config, { maxAttempts: 1 })
  try {
    const response = await lease.client.send(
      new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }),
      { abortSignal: signal },
    )
    const body = validateResponse(response, expectedSize)
    return { body, release: () => lease.release({ retire: signal.aborted }) }
  } catch {
    lease.release({ retire: signal.aborted })
    throw unavailable()
  }
}

function watchBodyAbort(body: Readable, signal: AbortSignal): () => void {
  const abortBody = () => body.destroy()
  signal.addEventListener('abort', abortBody, { once: true })
  if (signal.aborted) abortBody()
  return () => {
    signal.removeEventListener('abort', abortBody)
    if (!body.destroyed) body.destroy()
  }
}

async function verifySource(
  file: VerifiedSourceFile,
  { destination, signal, limit }: { destination?: string; signal: AbortSignal; limit?: bigint },
): Promise<void> {
  const source = verifiedContent(file, limit)
  if (!source) throw unavailable()
  const opened = await openVerifiedSource(file, { expectedSize: source.size, signal })
  const releaseBody = watchBodyAbort(opened.body, signal)
  try {
    const options = { body: opened.body, source, signal }
    if (destination === undefined) await copyVerifiedBody(options)
    else await stageBody({ ...options, destination })
  } catch {
    throw unavailable()
  } finally {
    releaseBody()
    opened.release()
  }
}

export function hasVerifiedPeopleSource(file: VerifiedSourceFile): boolean {
  return verifiedContent(file) !== undefined
}

export async function stageVerifiedPeopleSource(
  file: VerifiedSourceFile,
  options: { destination: string; signal: AbortSignal },
): Promise<void> {
  await verifySource(file, options)
}

export async function verifyPeopleSourceDigest(file: VerifiedSourceFile, signal: AbortSignal): Promise<void> {
  await verifySource(file, { signal })
}

type VideoSource = VerifiedSourceFile & MediaSource & { compressedVersion: string | null }

// WHY: Hash only. The worker still reads bounded ranges and must reproduce the saved frame digest.
export function canStreamVideoDigest(file: VideoSource) {
  return file.sizeBytes > MAX_STILL_BYTES_BIGINT && isVideo(file.mimeType) &&
    (file.compressedVersion === null || isCurrentSourceCompressed(file)) &&
    verifiedContent(file, MAX_DIGEST_VIDEO_BYTES) !== undefined
}

export async function verifyVideoDigest(file: VideoSource, signal: AbortSignal) {
  if (!canStreamVideoDigest(file)) throw unavailable()
  await verifySource(file, { signal, limit: MAX_DIGEST_VIDEO_BYTES })
}
