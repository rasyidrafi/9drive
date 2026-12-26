import { GetObjectCommand, type GetObjectCommandOutput } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File } from '@prisma/client'
import { Readable } from 'node:stream'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

export type SourceFile = File & { connectedAccount: ConnectedAccount }
export type OpenedSource = { body: Readable; close: () => void }
export type SourceRange = { total: bigint; length: bigint; signal: AbortSignal }
const ONE_BYTE = 1n

export function changed(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'RENDITION_SOURCE_CHANGED', 'The source file is unavailable or has changed.')
}

export function unavailable(): HttpError {
  return new HttpError(HTTP.BAD_GATEWAY, 'RENDITION_SOURCE_UNAVAILABLE', 'Could not stage the source file.')
}

export function abortFailure(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error('Source staging was cancelled.')
}

export function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortFailure(signal)
}

// WHY: Provider setup and metadata inspection cannot all be cancelled. Do not let
// WHY: one hold staging past the caller's deadline; close a resource that arrives late.
export function abortable<T>(signal: AbortSignal, { work, onLate }: { work: () => Promise<T>; onLate?: (value: T) => void }): Promise<T> {
  if (signal.aborted) return Promise.reject(abortFailure(signal))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (complete: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      complete()
    }
    const onAbort = () => finish(() => reject(abortFailure(signal)))
    signal.addEventListener('abort', onAbort, { once: true })
    let pending: Promise<T>
    try {
      pending = Promise.resolve(work())
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error('Source staging failed.', { cause: error })))
      return
    }
    void pending.then(value => {
      if (settled) {
        onLate?.(value)
        return
      }
      finish(() => resolve(value))
    }).catch((error: unknown) => {
      finish(() => reject(error instanceof Error ? error : new Error('Source staging failed.', { cause: error })))
    })
  })
}

function toReadable(body: unknown): Readable | null {
  if (body instanceof Readable) return body
  if (body == null) return null
  if (typeof (body as { getReader?: unknown }).getReader === 'function') {
    return Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>)
  }
  if (typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function') {
    return Readable.from(body as AsyncIterable<Uint8Array>)
  }
  if (body instanceof Uint8Array) return Readable.from([Buffer.from(body)])
  return null
}

function discard(body: unknown) {
  if (body === null || typeof body !== 'object') return
  const value = body as { destroy?: () => void; cancel?: () => Promise<void> }
  try {
    if (typeof value.destroy === 'function') value.destroy()
    else if (typeof value.cancel === 'function') void value.cancel().catch(() => undefined)
  } catch { /* WHY: The abandoned body may already be closed. */ }
}

function decimalBigInt(value: string | undefined): bigint | undefined | null {
  if (value === undefined) return undefined
  if (!/^\d{1,30}$/.test(value)) return null
  return BigInt(value)
}

function matchesRange(contentRange: string, { endByte, total }: { endByte: bigint; total: bigint }): boolean {
  const match = /^bytes 0-(\d+)\/(\d+)$/.exec(contentRange)
  return match !== null && BigInt(match[1]) === endByte && BigInt(match[2]) === total
}

function hasS3Range(response: GetObjectCommandOutput, { total, length }: SourceRange): boolean {
  const { $metadata: { httpStatusCode: status } = {}, ContentRange: range } = response
  // WHY: Filen can return a partial 200; accept it only with an exact range.
  if (status === HTTP.PARTIAL_CONTENT || range !== undefined) {
    return matchesRange(range ?? '', { endByte: length - ONE_BYTE, total })
  }
  return length === total
}

function hasS3Length(value: number | undefined, length: bigint): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0 && BigInt(value) === length)
}

function s3Body(response: GetObjectCommandOutput, range: SourceRange): Readable {
  const { $metadata: { httpStatusCode: status } = {}, ContentEncoding: encoding = '' } = response
  const valid = (status === HTTP.OK || status === HTTP.PARTIAL_CONTENT) &&
    (encoding === '' || encoding.toLowerCase() === 'identity') &&
    hasS3Range(response, range) && hasS3Length(response.ContentLength, range.length)
  const body = valid ? toReadable(response.Body) : null
  if (body) return body
  discard(response.Body)
  throw unavailable()
}

function ownedBody(body: Readable, dispose: () => void): OpenedSource {
  let closed = false
  return { body, close: () => {
    if (closed) return
    closed = true
    dispose()
  } }
}

async function openS3(file: SourceFile, range: SourceRange & { etag: string }): Promise<OpenedSource> {
  const { length, signal, etag } = range
  let config: Awaited<ReturnType<typeof getS3ConfigForAccount>>
  try {
    config = await abortable(signal, { work: () => getS3ConfigForAccount(file.connectedAccountId, file.userId) })
  } catch {
    if (signal.aborted) throw abortFailure(signal)
    throw unavailable()
  }
  const client = createS3Client(config)
  const endByte = length - ONE_BYTE
  try {
    if (signal.aborted) throw abortFailure(signal)
    const pending = client.send(new GetObjectCommand({
      Bucket: config.bucket,
      Key: file.providerFileId,
      Range: `bytes=0-${endByte}`,
      IfMatch: etag,
    }), { abortSignal: signal })
    const response = await abortable(signal, { work: () => pending, onLate: value => {
      discard(value.Body)
      client.destroy()
    } })
    const body = s3Body(response, range)
    return ownedBody(body, () => {
      body.destroy()
      client.destroy()
    })
  } catch (error) {
    client.destroy()
    if (signal.aborted) throw abortFailure(signal)
    if (error instanceof HttpError) throw error
    throw unavailable()
  }
}

function hasGoogleRange(response: Response, { total, length }: SourceRange): boolean {
  const contentRange = response.headers.get('content-range')
  if (response.status === HTTP.PARTIAL_CONTENT) {
    return matchesRange((contentRange ?? '').toLowerCase(), { endByte: length - ONE_BYTE, total })
  }
  return response.status === HTTP.OK && contentRange === null && length === total
}

function googleBody(response: Response, range: SourceRange): Readable {
  const encoding = response.headers.get('content-encoding')
  const length = decimalBigInt(response.headers.get('content-length') ?? undefined)
  const valid = (encoding === null || encoding.toLowerCase() === 'identity') &&
    (length === undefined || length === range.length) && hasGoogleRange(response, range)
  const body = valid ? toReadable(response.body) : null
  if (body) return body
  void response.body?.cancel().catch(() => undefined)
  throw unavailable()
}

async function openGoogle(file: SourceFile, range: SourceRange): Promise<OpenedSource> {
  const { length, signal } = range
  const endByte = length - ONE_BYTE
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  try {
    const auth = await abortable(signal, { work: () => getAuthedGoogleClient(file.connectedAccount) })
    const headers = normalizeHeaders(await abortable(signal, { work: () => auth.getRequestHeaders() }))
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.providerFileId)}?alt=media&supportsAllDrives=true`
    const pending = fetch(url, {
      headers: { ...headers, 'Accept-Encoding': 'identity', Range: `bytes=0-${endByte}` },
      redirect: 'error',
      signal: controller.signal,
    })
    const response = await abortable(signal, { work: () => pending, onLate: value => {
      controller.abort()
      void value.body?.cancel().catch(() => undefined)
    } })
    const body = googleBody(response, range)
    return ownedBody(body, () => {
      signal.removeEventListener('abort', onAbort)
      controller.abort()
      body.destroy()
    })
  } catch (error) {
    controller.abort()
    signal.removeEventListener('abort', onAbort)
    if (signal.aborted) throw abortFailure(signal)
    if (error instanceof HttpError) throw error
    throw unavailable()
  }
}

export async function openSource(file: SourceFile, range: SourceRange & { etag: string }): Promise<OpenedSource> {
  if (file.provider === 's3') return await openS3(file, range)
  if (file.provider === 'google_drive') return await openGoogle(file, range)
  throw changed()
}
