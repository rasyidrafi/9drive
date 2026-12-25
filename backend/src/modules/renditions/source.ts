import type { ConnectedAccount, File } from '@prisma/client'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { HttpError } from '../../utils/http-error.js'
import { provider } from '../compression/provider.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { maxInputBytes, renditionKind } from './queue.js'

type SourceFile = File & { connectedAccount: ConnectedAccount }
type Provider = ReturnType<typeof provider>
type ObjectInfo = NonNullable<Awaited<ReturnType<Provider['inspect']>>>
type OpenedSource = { body: Readable; close: () => void }

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

function changed(): HttpError {
  return new HttpError(409, 'RENDITION_SOURCE_CHANGED', 'The source file is unavailable or has changed.')
}

function unavailable(): HttpError {
  return new HttpError(502, 'RENDITION_SOURCE_UNAVAILABLE', 'Could not stage the source file.')
}

function abortFailure(signal: AbortSignal): Error {
  const reason = signal.reason
  return reason instanceof Error ? reason : new Error('Source staging was cancelled.')
}

// Provider setup and metadata inspection cannot all be cancelled. Do not let
// one hold staging past the caller's deadline; close a resource that arrives late.
function abortable<T>(signal: AbortSignal, work: () => Promise<T>, onLate?: (value: T) => void): Promise<T> {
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
      finish(() => reject(error))
      return
    }
    pending.then(value => {
      if (settled) {
        onLate?.(value)
        return
      }
      finish(() => resolve(value))
    }, error => finish(() => reject(error)))
  })
}

function sameInfo(first: ObjectInfo, second: ObjectInfo): boolean {
  return first.id === second.id && first.size === second.size && first.mimeType === second.mimeType &&
    first.checksum === second.checksum && first.etag === second.etag
}

async function inspectVersion(store: Provider, file: SourceFile, expected: bigint, signal: AbortSignal): Promise<ObjectInfo> {
  let info: Awaited<ReturnType<Provider['inspect']>>
  try {
    info = await abortable(signal, () => store.inspect(file, file.providerFileId))
  } catch {
    if (signal.aborted) throw abortFailure(signal)
    throw unavailable()
  }
  if (!info || info.id !== file.providerFileId || info.size !== expected ||
      typeof info.etag !== 'string' || !info.etag) throw changed()
  if (file.checksum && (typeof info.checksum !== 'string' || !info.checksum ||
      info.checksum.toLowerCase() !== file.checksum.toLowerCase())) throw changed()
  if (info.mimeType && info.mimeType.toLowerCase() !== file.mimeType.toLowerCase()) throw changed()
  return info
}

function toReadable(body: unknown): Readable | null {
  if (body instanceof Readable) return body
  if (body && typeof (body as { getReader?: unknown }).getReader === 'function') {
    return Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>)
  }
  if (body && typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function') {
    return Readable.from(body as AsyncIterable<Uint8Array>)
  }
  if (body instanceof Uint8Array) return Readable.from([Buffer.from(body)])
  return null
}

function discard(body: unknown) {
  if (!body || typeof body !== 'object') return
  const value = body as { destroy?: () => void; cancel?: () => Promise<void> }
  try {
    if (typeof value.destroy === 'function') value.destroy()
    else if (typeof value.cancel === 'function') void value.cancel().catch(() => {})
  } catch { /* already closed */ }
}

function decimalBigInt(value: string | undefined): bigint | undefined | null {
  if (value === undefined) return undefined
  if (!/^\d{1,30}$/.test(value)) return null
  return BigInt(value)
}

async function openS3(file: SourceFile, total: bigint, length: bigint, etag: string, signal: AbortSignal): Promise<OpenedSource> {
  let config: Awaited<ReturnType<typeof getS3ConfigForAccount>>
  try {
    config = await abortable(signal, () => getS3ConfigForAccount(file.connectedAccountId, file.userId))
  } catch {
    if (signal.aborted) throw abortFailure(signal)
    throw unavailable()
  }
  const client = createS3Client(config)
  try {
    if (signal.aborted) throw abortFailure(signal)
    const pending = client.send(new GetObjectCommand({
      Bucket: config.bucket,
      Key: file.providerFileId,
      Range: `bytes=0-${length - 1n}`,
      IfMatch: etag,
    }), { abortSignal: signal })
    const response = await abortable(signal, () => pending, value => {
      discard(value?.Body)
      client.destroy()
    })
    const status = response.$metadata?.httpStatusCode
    if (status !== 200 && status !== 206) {
      discard(response.Body)
      throw unavailable()
    }
    const encoding = response.ContentEncoding
    if (encoding && encoding.toLowerCase() !== 'identity') {
      discard(response.Body)
      throw unavailable()
    }
    // Filen can return a partial 200. Accept it only with an exact range.
    if (status === 206 || response.ContentRange !== undefined) {
      const match = /^bytes 0-(\d+)\/(\d+)$/.exec(response.ContentRange ?? '')
      if (!match || BigInt(match[1]) !== length - 1n || BigInt(match[2]) !== total) {
        discard(response.Body)
        throw unavailable()
      }
    } else if (length !== total) {
      discard(response.Body)
      throw unavailable()
    }
    if (response.ContentLength !== undefined) {
      if (!Number.isSafeInteger(response.ContentLength) || response.ContentLength < 0 ||
          BigInt(response.ContentLength) !== length) {
        discard(response.Body)
        throw unavailable()
      }
    }
    const body = toReadable(response.Body)
    if (!body) {
      discard(response.Body)
      throw unavailable()
    }
    let closed = false
    return {
      body,
      close: () => {
        if (closed) return
        closed = true
        body.destroy()
        client.destroy()
      },
    }
  } catch (error) {
    client.destroy()
    if (signal.aborted) throw abortFailure(signal)
    if (error instanceof HttpError) throw error
    throw unavailable()
  }
}

async function openGoogle(file: SourceFile, total: bigint, length: bigint, signal: AbortSignal): Promise<OpenedSource> {
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  try {
    const auth = await abortable(signal, () => getAuthedGoogleClient(file.connectedAccount))
    const headers = normalizeHeaders(await abortable(signal, () => auth.getRequestHeaders()))
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.providerFileId)}?alt=media&supportsAllDrives=true`
    const pending = fetch(url, {
      headers: { ...headers, 'Accept-Encoding': 'identity', Range: `bytes=0-${length - 1n}` },
      redirect: 'error',
      signal: controller.signal,
    })
    const response = await abortable(signal, () => pending, value => {
      controller.abort()
      void value.body?.cancel().catch(() => {})
    })
    const encoding = response.headers.get('content-encoding')
    if (response.status !== 200 && response.status !== 206) {
      void response.body?.cancel().catch(() => {})
      throw unavailable()
    }
    if (encoding !== null && encoding.toLowerCase() !== 'identity') {
      void response.body?.cancel().catch(() => {})
      throw unavailable()
    }
    const contentRange = response.headers.get('content-range')
    const contentLength = decimalBigInt(response.headers.get('content-length') ?? undefined)
    const exactRange = response.status === 206 && (() => {
      const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(contentRange ?? '')
      return !!match && BigInt(match[1]) === length - 1n && BigInt(match[2]) === total
    })()
    const fullObject = response.status === 200 && contentRange === null && length === total
    if ((!exactRange && !fullObject) || contentLength === null ||
        (contentLength !== undefined && contentLength !== length) || !response.body) {
      void response.body?.cancel().catch(() => {})
      throw unavailable()
    }
    const body = toReadable(response.body)
    if (!body) {
      void response.body.cancel().catch(() => {})
      throw unavailable()
    }
    let closed = false
    return {
      body,
      close: () => {
        if (closed) return
        closed = true
        signal.removeEventListener('abort', onAbort)
        controller.abort()
        body.destroy()
      },
    }
  } catch (error) {
    controller.abort()
    signal.removeEventListener('abort', onAbort)
    if (signal.aborted) throw abortFailure(signal)
    if (error instanceof HttpError) throw error
    throw unavailable()
  }
}

function openSource(file: SourceFile, total: bigint, length: bigint, info: ObjectInfo, signal: AbortSignal): Promise<OpenedSource> {
  if (file.provider === 's3') return openS3(file, total, length, info.etag, signal)
  if (file.provider === 'google_drive') return openGoogle(file, total, length, signal)
  return Promise.reject(changed())
}

/**
 * Download one private provider original into a new file for a worker that
 * needs local random access (for example FFmpeg). Credentials stay in the
 * backend; only the staging worker chooses when a local source is worthwhile.
 * The destination must not already exist, is created with private permissions
 * and is removed on cancellation, provider failure or any version/byte error.
 */
export async function stageSource(
  file: SourceFile,
  destination: string,
  signal: AbortSignal,
  prefixBytes?: bigint,
): Promise<void> {
  if (signal.aborted) throw abortFailure(signal)
  if (typeof destination !== 'string' || !destination) throw unavailable()
  if (!file || file.status !== 'active' || file.deletedAt !== null) throw changed()
  if (typeof file.providerFileId !== 'string' || !file.providerFileId ||
      typeof file.mimeType !== 'string' || !file.mimeType) throw changed()
  const limit = BigInt(maxInputBytes(renditionKind(file) ?? 'video'))
  if (typeof file.sizeBytes !== 'bigint' || file.sizeBytes <= 0n ||
      file.sizeBytes > limit || file.sizeBytes > MAX_SAFE_BIGINT) throw changed()
  if (prefixBytes !== undefined && (typeof prefixBytes !== 'bigint' || prefixBytes <= 0n)) throw changed()

  const expected = file.sizeBytes
  const length = prefixBytes !== undefined && prefixBytes < expected ? prefixBytes : expected
  let store: Provider
  try {
    // Reused provider validation: owner, account, connection status and provider.
    store = provider(file)
  } catch {
    throw changed()
  }

  let handle: FileHandle | undefined
  let created = false
  let complete = false
  let source: OpenedSource | undefined
  try {
    try {
      handle = await open(destination, 'wx', 0o600)
      created = true
    } catch {
      if (signal.aborted) throw abortFailure(signal)
      throw unavailable()
    }
    const output = handle
    if (signal.aborted) throw abortFailure(signal)

    const before = await inspectVersion(store, file, expected, signal)
    if (signal.aborted) throw abortFailure(signal)

    source = await openSource(file, expected, length, before, signal)
    if (signal.aborted) throw abortFailure(signal)

    let received = 0n
    let position = 0
    const ceiling = Number(length)
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        void (async () => {
          if (signal.aborted) throw abortFailure(signal)
          if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) throw unavailable()
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          if (bytes.length === 0) return
          received += BigInt(bytes.length)
          if (received > length) throw unavailable()
          let offset = 0
          while (offset < bytes.length) {
            const { bytesWritten } = await output.write(bytes, offset, bytes.length - offset, position)
            if (bytesWritten <= 0) throw unavailable()
            offset += bytesWritten
            position += bytesWritten
            if (position > ceiling) throw unavailable()
          }
        })().then(() => callback(), error => callback(error instanceof Error ? error : unavailable()))
      },
    })

    try {
      await pipeline(source.body, sink, { signal })
    } catch {
      if (signal.aborted) throw abortFailure(signal)
      throw unavailable()
    }
    source.close()
    source = undefined
    if (signal.aborted) throw abortFailure(signal)
    if (received !== length || BigInt(position) !== length) throw unavailable()

    await output.sync()
    await output.close()
    handle = undefined
    if (signal.aborted) throw abortFailure(signal)

    // Re-read provider metadata after the body so a replacement during transfer
    // cannot be published as the version the worker started with.
    const after = await inspectVersion(store, file, expected, signal)
    if (!sameInfo(before, after)) throw changed()
    if (signal.aborted) throw abortFailure(signal)
    complete = true
  } catch (error) {
    if (signal.aborted) throw abortFailure(signal)
    if (error instanceof HttpError) throw error
    throw unavailable()
  } finally {
    source?.close()
    if (handle) await handle.close().catch(() => { /* already closed */ })
    if (created && !complete) await unlink(destination).catch(() => { /* best-effort cleanup */ })
  }
}
