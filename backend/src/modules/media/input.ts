import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File, MediaJob } from '@prisma/client'
import type { Request, Response } from 'express'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { recordCaptureDate } from '../files/capture-date.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { checkLease } from './scheduler.js'
import type { WorkerIdentity } from './types.js'

type Job = MediaJob & { file: File }
type Selection = { start: bigint; end: bigint; length: bigint; partial: boolean }
type Origin = { body: Readable; status: number; length: string | undefined; range: string | undefined; encoding: string | undefined; close: () => void }

const MAX_IMAGE_BYTES = 16 * 1024 * 1024 // Profile 1 still-image input limit.
const MAX_CAPTURE_READS = 4
const MAX_CAPTURE_WAITERS = 32
const LEASE_CHECK_BYTES = 1024 * 1024
const LEASE_CHECK_MS = 1000
const TRANSFER_TIMEOUT_MS = 45_000
let captureReads = 0
const captureWaiters: Array<() => void> = []

function unavailable() {
  return new HttpError(502, 'MEDIA_SOURCE_UNAVAILABLE', 'Could not retrieve the media source.')
}

// Provider credential/config lookups are not all abort-aware. Do not let one
// hold an input request past its deadline or after the client disconnects.
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {})
    return Promise.reject(unavailable())
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(unavailable()) }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}

/** Only single byte ranges are supported. Reject malformed and multi-ranges. */
function selectRange(header: string | undefined, total: bigint): Selection {
  if (header === undefined) return { start: 0n, end: total - 1n, length: total, partial: false }
  if (header.length > 128) throw new Error('invalid range')
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match || (!match[1] && !match[2]) || total <= 0n) throw new Error('invalid range')
  let start: bigint
  let end: bigint
  if (!match[1]) {
    const suffix = BigInt(match[2])
    if (suffix === 0n) throw new Error('invalid range')
    start = suffix >= total ? 0n : total - suffix
    end = total - 1n
  } else {
    start = BigInt(match[1])
    end = match[2] ? BigInt(match[2]) : total - 1n
    if (start >= total || end < start) throw new Error('invalid range')
    if (end >= total) end = total - 1n
  }
  return { start, end, length: end - start + 1n, partial: true }
}

function sameSource(first: Job, current: Job) {
  const a = first.file
  const b = current.file
  return first.id === current.id && first.task === current.task && first.sourceVersion === current.sourceVersion
    && a.id === b.id && a.userId === b.userId && a.connectedAccountId === b.connectedAccountId
    && a.provider === b.provider && a.providerFileId === b.providerFileId
    && a.sizeBytes === b.sizeBytes && a.mimeType === b.mimeType && a.checksum === b.checksum
}

async function acquireCaptureSlot(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) throw unavailable()
  if (captureReads >= MAX_CAPTURE_READS) {
    if (captureWaiters.length >= MAX_CAPTURE_WAITERS) throw new HttpError(503, 'MEDIA_INPUT_BUSY', 'Retry the media input later.')
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        const index = captureWaiters.indexOf(onReady)
        if (index !== -1) captureWaiters.splice(index, 1)
      }
      const onReady = () => { cleanup(); resolve() }
      const onAbort = () => { cleanup(); reject(unavailable()) }
      const timer = setTimeout(() => { cleanup(); reject(new HttpError(503, 'MEDIA_INPUT_BUSY', 'Retry the media input later.')) }, 10_000)
      signal.addEventListener('abort', onAbort, { once: true })
      captureWaiters.push(onReady)
    })
  } else {
    captureReads++
  }
  // A released slot is transferred directly to the next waiter.
  return () => {
    const next = captureWaiters.shift()
    if (next) next()
    else captureReads--
  }
}

async function openOrigin(file: File, account: ConnectedAccount, selection: Selection, signal: AbortSignal): Promise<Origin> {
  const range = selection.partial ? `bytes=${selection.start}-${selection.end}` : undefined
  if (file.provider === 's3') {
    const config = await abortable(getS3ConfigForAccount(file.connectedAccountId, file.userId), signal)
    const client = createS3Client(config)
    try {
      const pending = client.send(new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId, Range: range }), { abortSignal: signal })
      void pending.then(response => { if (signal.aborted) (response.Body as Readable | undefined)?.destroy() }, () => {})
      const response = await abortable(pending, signal)
      const body = response.Body as Readable | undefined
      if (!body && selection.length !== 0n) throw unavailable()
      return {
        body: body ?? Readable.from([]),
        status: response.$metadata.httpStatusCode ?? 0,
        length: response.ContentLength === undefined ? undefined : String(response.ContentLength),
        range: response.ContentRange,
        encoding: response.ContentEncoding,
        close: () => { body?.destroy(); client.destroy() },
      }
    } catch {
      client.destroy()
      throw unavailable()
    }
  }
  if (file.provider !== 'google_drive') throw unavailable()
  try {
    const auth = await abortable(getAuthedGoogleClient(account), signal)
    const headers = normalizeHeaders(await abortable(auth.getRequestHeaders(), signal))
    const pending = fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.providerFileId)}?alt=media`, {
      headers: { ...headers, 'Accept-Encoding': 'identity', ...(range ? { Range: range } : {}) }, signal,
    })
    void pending.then(response => { if (signal.aborted) void response.body?.cancel().catch(() => {}) }, () => {})
    const response = await abortable(pending, signal)
    if (!response.body && selection.length !== 0n) throw unavailable()
    const body = response.body ? Readable.from(response.body as unknown as AsyncIterable<Uint8Array>) : Readable.from([])
    return {
      body, status: response.status,
      length: response.headers.get('content-length') ?? undefined,
      range: response.headers.get('content-range') ?? undefined,
      encoding: response.headers.get('content-encoding') ?? undefined,
      close: () => { body.destroy() },
    }
  } catch {
    throw unavailable()
  }
}

/** Never relabel a provider's ignored or wrong Range as the requested bytes. */
function validateOrigin(origin: Origin, selection: Selection, total: bigint) {
  if (origin.encoding && origin.encoding.toLowerCase() !== 'identity') throw unavailable()
  if (selection.partial) {
    const match = origin.range && /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(origin.range)
    if ((origin.status !== 200 && origin.status !== 206) || !match
      || BigInt(match[1]) !== selection.start || BigInt(match[2]) !== selection.end || BigInt(match[3]) !== total) throw unavailable()
  } else if (origin.status !== 200 || origin.range) {
    throw unavailable()
  }
  if (origin.length !== undefined && (!/^\d+$/.test(origin.length) || BigInt(origin.length) !== selection.length)) throw unavailable()
}

/** Buffer one complete, bounded image so EXIF enrichment remains server-side. */
async function collectImage(origin: Origin, size: number, verify: () => Promise<Job>) {
  const result = Buffer.allocUnsafe(size)
  let offset = 0
  let lastCheck = Date.now()
  let sinceCheck = 0
  for await (const value of origin.body) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array)
    if (offset + chunk.length > size) throw unavailable()
    chunk.copy(result, offset)
    offset += chunk.length
    sinceCheck += chunk.length
    if (sinceCheck >= LEASE_CHECK_BYTES || Date.now() - lastCheck >= LEASE_CHECK_MS) {
      await verify()
      lastCheck = Date.now()
      sinceCheck = 0
    }
  }
  if (offset !== size) throw unavailable()
  return result
}

export async function serveInput(req: Request, res: Response, worker: WorkerIdentity, id: string, lease: string): Promise<void> {
  const abort = new AbortController()
  const onClose = () => { if (!res.writableFinished) abort.abort() }
  res.once('close', onClose)
  let origin: Origin | undefined
  let releaseCapture: (() => void) | undefined
  let verifyInFlight: Promise<Job> | undefined
  try {
    const first = await prisma.$transaction(tx => checkLease(tx, worker, id, lease))
    const verify = () => {
      if (!verifyInFlight) {
        verifyInFlight = prisma.$transaction(tx => checkLease(tx, worker, id, lease)).then(current => {
          if (!sameSource(first, current)) throw new HttpError(409, 'MEDIA_SOURCE_CHANGED', 'The media source has changed.')
          return current
        }).finally(() => { verifyInFlight = undefined })
      }
      return verifyInFlight
    }
    const file = first.file
    if (file.sizeBytes < 0n) throw unavailable()
    let selection: Selection
    try {
      selection = selectRange(req.headers.range, file.sizeBytes)
    } catch {
      res.setHeader('Content-Range', `bytes */${file.sizeBytes}`)
      throw new HttpError(416, 'MEDIA_INVALID_RANGE', 'The requested range is not satisfiable.')
    }
    const account = await prisma.connectedAccount.findFirst({
      where: { id: file.connectedAccountId, userId: file.userId, provider: file.provider, status: 'connected' },
    })
    if (!account || abort.signal.aborted) throw unavailable()

    // Capture-date parsing needs the complete original. Read one bounded
    // image and use the same bytes to serve any requested range. Videos and
    // images over the still-image profile limit stay streaming.
    let buffered: Buffer | undefined
    if (first.task === 'image.thumbnail' && file.mediaIndexedAt === null && file.sizeBytes > 0n && file.sizeBytes <= BigInt(MAX_IMAGE_BYTES)) {
      releaseCapture = await acquireCaptureSlot(abort.signal)
      await verify()
      const full: Selection = { start: 0n, end: file.sizeBytes - 1n, length: file.sizeBytes, partial: false }
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)])
      origin = await openOrigin(file, account, full, signal)
      validateOrigin(origin, full, file.sizeBytes)
      await verify()
      const closeOnAbort = () => origin?.body.destroy()
      signal.addEventListener('abort', closeOnAbort, { once: true })
      try {
        buffered = await collectImage(origin, Number(file.sizeBytes), verify)
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw unavailable()
      } finally {
        signal.removeEventListener('abort', closeOnAbort)
        origin.close()
        origin = undefined
      }
      // Use the newest metadata snapshot: renames and moves do not change
      // the source, but recordCaptureDate optimistically guards updatedAt.
      const current = await verify()
      await recordCaptureDate(current.file, buffered)
      await verify()
    }

    const transferSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)])
    if (buffered) {
      const bytes = selection.partial ? buffered.subarray(Number(selection.start), Number(selection.end + 1n)) : buffered
      origin = { body: Readable.from([bytes]), status: 200, length: String(bytes.length), range: undefined, encoding: undefined, close: () => {} }
    } else {
      origin = await openOrigin(file, account, selection, transferSignal)
      validateOrigin(origin, selection, file.sizeBytes)
    }
    await verify() // Provider setup may have raced revocation, expiry or replacement.
    if (transferSignal.aborted) throw unavailable()

    res.status(selection.partial ? 206 : 200)
    res.setHeader('Content-Type', file.mimeType)
    res.setHeader('Content-Length', selection.length.toString())
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (selection.partial) res.setHeader('Content-Range', `bytes ${selection.start}-${selection.end}/${file.sizeBytes}`)

    let seen = 0n
    let sinceCheck = 0
    let lastCheck = Date.now()
    const guard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        seen += BigInt(chunk.length)
        sinceCheck += chunk.length
        if (seen > selection.length) return callback(unavailable())
        if (sinceCheck < LEASE_CHECK_BYTES && Date.now() - lastCheck < LEASE_CHECK_MS) return callback(null, chunk)
        verify().then(() => {
          sinceCheck = 0
          lastCheck = Date.now()
          callback(null, chunk)
        }, callback)
      },
      flush(callback) {
        if (seen !== selection.length) return callback(unavailable())
        verify().then(() => callback(), callback)
      },
    })
    // A stalled origin must not keep a revoked or expired lease open forever.
    const timer = setInterval(() => {
      void verify().catch(() => { abort.abort(); origin?.body.destroy(); res.destroy() })
    }, LEASE_CHECK_MS)
    timer.unref()
    const onAbort = () => { origin?.body.destroy(); res.destroy() }
    transferSignal.addEventListener('abort', onAbort, { once: true })
    try {
      await pipeline(origin.body, guard, res)
    } finally {
      clearInterval(timer)
      transferSignal.removeEventListener('abort', onAbort)
    }
  } finally {
    origin?.close()
    releaseCapture?.()
    res.off('close', onClose)
  }
}
