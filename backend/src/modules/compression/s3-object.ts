import { HeadObjectCommand, type HeadObjectCommandOutput, type S3Client } from '@aws-sdk/client-s3'
import { HTTP } from '../../utils/http-status.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import type { ObjectInfo, StorageContext } from './provider.js'

export type S3Target = { bucket: string; key: string }
type S3Access = { bucket: string; client: S3Client }
const DEFAULT_OBJECT_INSPECTION_TIMEOUT_MS = 15_000
const MAX_OBJECT_INSPECTION_TIMEOUT_MS = 60_000

export type ObjectReadOptions = { signal?: AbortSignal; timeoutMs?: number }
export type InspectTarget = string | ({ id: string } & ObjectReadOptions)

export function createObjectReadDeadline(options: ObjectReadOptions = {}) {
  const controller = new AbortController()
  let cleanupAbort: () => void = () => undefined
  if (options.signal !== undefined) {
    const source = options.signal
    if (source.aborted) {
      controller.abort(source.reason)
      return { signal: controller.signal, dispose: () => undefined }
    }
    const onAbort = () => controller.abort(source.reason ?? new Error('Object inspection was cancelled.'))
    source.addEventListener('abort', onAbort, { once: true })
    cleanupAbort = () => source.removeEventListener('abort', onAbort)
  }
  const requested = options.timeoutMs
  const timeoutMs = typeof requested === 'number' && Number.isFinite(requested) && requested > 0
    ? Math.min(Math.floor(requested), MAX_OBJECT_INSPECTION_TIMEOUT_MS)
    : DEFAULT_OBJECT_INSPECTION_TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(new Error('Object inspection timed out.')), timeoutMs)
  timer.unref()
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      cleanupAbort()
    },
  }
}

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
  return (
    failure?.$metadata?.httpStatusCode ??
    failure?.$response?.statusCode ??
    failure?.statusCode ??
    failure?.status
  )
}

function failureName(error: unknown) {
  const failure = error as Failure | null
  return failure?.name ?? failure?.Code ?? failure?.code
}

export function isNotFound(error: unknown) {
  const name = failureName(error)
  return (
    failureStatus(error) === HTTP.NOT_FOUND ||
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    name === 'NoSuchVersion'
  )
}

export function isNoSuchUpload(error: unknown) {
  return failureName(error) === 'NoSuchUpload' || failureStatus(error) === HTTP.NOT_FOUND
}

export function responseStatus(response: { $metadata?: { httpStatusCode?: number } }) {
  return response.$metadata?.httpStatusCode
}

function statusName(status: number): string {
  if (status === HTTP.NOT_FOUND) return 'NotFound'
  if (status === HTTP.PRECONDITION_FAILED) return 'PreconditionFailed'
  return 'S3RequestFailed'
}

export function assertSuccess(
  response: { $metadata?: { httpStatusCode?: number } },
  message: string,
) {
  const status = responseStatus(response)
  if (status === undefined || status < HTTP.BAD_REQUEST) return
  throw Object.assign(new Error(message), {
    name: statusName(status),
    $metadata: { httpStatusCode: status },
  })
}

export async function acquireForFile(file: StorageContext) {
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  return { bucket: config.bucket, ...acquireS3Client(config) }
}

export async function withS3<T>(
  file: StorageContext,
  work: (access: S3Access) => Promise<T>,
): Promise<T> {
  const { bucket, client, release } = await acquireForFile(file)
  try {
    return await work({ bucket, client })
  } finally {
    release()
  }
}

function objectChecksum(response: HeadObjectCommandOutput, etag: string): string {
  return (
    response.ChecksumSHA256 ??
    response.ChecksumSHA512 ??
    response.ChecksumSHA1 ??
    response.ChecksumCRC64NVME ??
    response.ChecksumCRC32C ??
    response.ChecksumCRC32 ??
    response.ChecksumMD5 ??
    etag
  )
}

function objectRevision(response: HeadObjectCommandOutput) {
  const { VersionId, LastModified } = response
  return {
    ...(VersionId !== undefined && VersionId !== '' && VersionId !== 'null' ? { versionId: VersionId } : {}),
    ...(LastModified ? { modifiedMs: LastModified.getTime() } : {}),
  }
}

function objectInfo(response: HeadObjectCommandOutput, key: string): ObjectInfo {
  const { ContentLength: size, ContentType: mimeType, ETag: rawEtag } = response
  if (size === undefined || !Number.isSafeInteger(size) || size < 0)
    throw new Error('S3 returned an invalid object size.')
  /* WHY: Some providers omit the ETag header entirely. Treat it as the blank
   * validator "" so generation binding falls back to Last-Modified + digest
   * instead of failing every inspection of that provider's objects. */
  const etag = rawEtag === undefined || rawEtag === '' ? '""' : rawEtag
  return {
    id: key,
    ...objectRevision(response),
    size: BigInt(size),
    mimeType: mimeType ?? '',
    checksum: objectChecksum(response, etag),
    etag,
  }
}

export async function headObject(
  client: S3Client,
  target: S3Target & ObjectReadOptions,
): Promise<ObjectInfo | null> {
  const deadline = createObjectReadDeadline(target)
  try {
    deadline.signal.throwIfAborted()
    const response = await client.send(
      new HeadObjectCommand({ Bucket: target.bucket, Key: target.key }),
      { abortSignal: deadline.signal },
    )
    deadline.signal.throwIfAborted()
    if (responseStatus(response) === HTTP.NOT_FOUND) return null
    assertSuccess(response, 'The S3 object metadata could not be read.')
    return objectInfo(response, target.key)
  } catch (error) {
    if (!deadline.signal.aborted && isNotFound(error)) return null
    throw error
  } finally {
    deadline.dispose()
  }
}
