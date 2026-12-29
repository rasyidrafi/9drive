import { offerInput } from '../workers/signed-input.js'
import type { File, MediaJob } from '@prisma/client'
import type { Request, Response } from 'express'
import { Readable, Transform, type TransformCallback } from 'node:stream'
import { threeArgumentCallback } from '../../utils/positional-callback.js'
import { pipeline } from 'node:stream/promises'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { recordCaptureDate } from '../files/capture-date.js'
import { assertLegacyPreviewAllowed } from '../recovery/restrictions.js'
import { abortable, openOrigin, type Origin, type Selection, type Source, unavailable, validateOrigin } from './input-origin.js'
import { checkLease } from './scheduler.js'
import type { WorkerIdentity } from './types.js'

type Job = MediaJob & { file: File }
type Verify = () => Promise<Job>
type InputLease = { worker: WorkerIdentity; id: string; lease: string }

const MAX_IMAGE_BYTES = 16_777_216n
const MAX_CAPTURE_READS = 4
const MAX_CAPTURE_WAITERS = 32
const MAX_RANGE_HEADER_LENGTH = 128
const CAPTURE_WAIT_TIMEOUT_MS = 10_000
const CAPTURE_READ_TIMEOUT_MS = 15_000
const LEASE_CHECK_BYTES = 1_048_576
const LEASE_CHECK_MS = 1000
const TRANSFER_TIMEOUT_MS = 45_000
let captureReads = 0
const captureWaiters: Array<() => void> = []

function fullSelection(total: bigint): Selection {
  return { start: BigInt(0), end: total - BigInt(1), length: total, partial: false }
}

function suffixSelection(value: string, total: bigint): Selection | undefined {
  if (value === '') return undefined
  const suffix = BigInt(value)
  if (suffix === BigInt(0)) return undefined
  const length = suffix < total ? suffix : total
  return { start: total - length, end: total - BigInt(1), length, partial: true }
}

// DESIGN: Accept a single byte range only; never expand a multi-range request.
function selectRange(header: string | undefined, total: bigint): Selection | undefined {
  if (header === undefined) return fullSelection(total)
  if (header.length > MAX_RANGE_HEADER_LENGTH || total <= BigInt(0)) return undefined
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (match === null) return undefined
  const [, firstByte, lastByte] = match
  if (firstByte === '') return suffixSelection(lastByte, total)
  const start = BigInt(firstByte)
  const last = total - BigInt(1)
  const requestedEnd = lastByte === '' ? last : BigInt(lastByte)
  if (start >= total || requestedEnd < start) return undefined
  const end = requestedEnd > last ? last : requestedEnd
  return { start, end, length: end - start + BigInt(1), partial: true }
}

function requestedSelection({ req, res }: { req: Request; res: Response }, total: bigint): Selection {
  if (total < BigInt(0)) throw unavailable()
  const selection = selectRange(req.headers.range, total)
  if (selection) return selection
  res.setHeader('Content-Range', `bytes */${total}`)
  throw new HttpError(HTTP.RANGE_NOT_SATISFIABLE, 'MEDIA_INVALID_RANGE', 'The requested range is not satisfiable.')
}

function sameFileSource(first: File, current: File) {
  return first.id === current.id && first.userId === current.userId
    && first.connectedAccountId === current.connectedAccountId && first.provider === current.provider
    && first.providerFileId === current.providerFileId && first.sizeBytes === current.sizeBytes
    && first.mimeType === current.mimeType && first.checksum === current.checksum
}

async function restrictedLease(access: InputLease): Promise<Job> {
  const job = await prisma.$transaction(tx => checkLease(tx, access))
  await assertLegacyPreviewAllowed(job.file)
  return job
}

function verifySource(first: Job, { worker, id, lease }: InputLease): Verify {
  let inFlight: Promise<Job> | undefined
  return () => {
    inFlight ??= prisma.$transaction(tx => checkLease(tx, { worker, id, lease })).then(async current => {
      if (first.id !== current.id || first.task !== current.task || first.sourceVersion !== current.sourceVersion || !sameFileSource(first.file, current.file)) {
        throw new HttpError(HTTP.CONFLICT, 'MEDIA_SOURCE_CHANGED', 'The media source has changed.')
      }
      await assertLegacyPreviewAllowed(current.file)
      return current
    }).finally(() => { inFlight = undefined })
    return inFlight
  }
}

function captureBusy() {
  return new HttpError(HTTP.SERVICE_UNAVAILABLE, 'MEDIA_INPUT_BUSY', 'Retry the media input later.')
}

async function acquireCaptureSlot(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) throw unavailable()
  if (captureReads >= MAX_CAPTURE_READS) {
    if (captureWaiters.length >= MAX_CAPTURE_WAITERS) throw captureBusy()
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        const index = captureWaiters.indexOf(onReady)
        if (index !== -1) captureWaiters.splice(index, 1)
      }
      const onReady = () => { cleanup(); resolve() }
      const onAbort = () => { cleanup(); reject(unavailable()) }
      const timer = setTimeout(() => { cleanup(); reject(captureBusy()) }, CAPTURE_WAIT_TIMEOUT_MS)
      signal.addEventListener('abort', onAbort, { once: true })
      captureWaiters.push(onReady)
    })
  } else {
    captureReads++
  }
  // DESIGN: Transfer the slot directly to the next waiter without releasing it to newcomers.
  return () => {
    const next = captureWaiters.shift()
    if (next) next()
    else captureReads--
  }
}

function leaseCheckpoint(verify: Verify) {
  let lastCheck = Date.now()
  let sinceCheck = 0
  return (bytes: number) => {
    sinceCheck += bytes
    if (sinceCheck < LEASE_CHECK_BYTES && Date.now() - lastCheck < LEASE_CHECK_MS) return undefined
    return verify().then(() => {
      lastCheck = Date.now()
      sinceCheck = 0
    })
  }
}

async function collectImage(body: Readable, { size, verify }: { size: number; verify: Verify }) {
  const result = Buffer.allocUnsafe(size)
  const checkpoint = leaseCheckpoint(verify)
  let offset = 0
  for await (const value of body) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array)
    if (offset + chunk.length > size) throw unavailable()
    chunk.copy(result, offset)
    offset += chunk.length
    const check = checkpoint(chunk.length)
    if (check) await check
  }
  if (offset !== size) throw unavailable()
  return result
}

// WHY: Capture parsing needs one complete bounded image; serve any Range from those same bytes.
async function captureImage(source: Source, { abort, verify }: { abort: AbortSignal; verify: Verify }) {
  await verify()
  const total = source.file.sizeBytes
  const selection = fullSelection(total)
  const signal = AbortSignal.any([abort, AbortSignal.timeout(CAPTURE_READ_TIMEOUT_MS)])
  const capture = await openOrigin(source, { selection, signal })
  const closeOnAbort = () => { capture.body.destroy() }
  const verifyCapture = () => abortable(verify(), signal)
  signal.addEventListener('abort', closeOnAbort, { once: true })
  try {
    validateOrigin(capture, { selection, total })
    await verifyCapture()
    const buffered = await collectImage(capture.body, { size: Number(total), verify: verifyCapture })
    if (signal.aborted) throw unavailable()
    return buffered
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw unavailable()
  } finally {
    signal.removeEventListener('abort', closeOnAbort)
    capture.close()
  }
}

function needsCapture({ task, file }: Job) {
  return task === 'image.thumbnail' && file.mediaIndexedAt === null && file.sizeBytes > BigInt(0) && file.sizeBytes <= MAX_IMAGE_BYTES
}

async function captureAndIndex(source: Source, options: { abort: AbortSignal; verify: Verify }) {
  const buffered = await captureImage(source, options)
  // WHY: Renames and moves do not change the source, but indexing optimistically guards updatedAt.
  const current = await options.verify()
  await recordCaptureDate(current.file, buffered)
  await options.verify()
  return buffered
}

function bufferedOrigin(buffered: Buffer, selection: Selection): Origin {
  const bytes = selection.partial ? buffered.subarray(Number(selection.start), Number(selection.end + BigInt(1))) : buffered
  return { body: Readable.from([bytes]), status: HTTP.OK, length: String(bytes.length), range: undefined, encoding: undefined, close: () => undefined }
}

function setInputHeaders(res: Response, { file, selection }: { file: File; selection: Selection }) {
  res.status(selection.partial ? HTTP.PARTIAL_CONTENT : HTTP.OK)
  res.setHeader('Content-Type', file.mimeType)
  res.setHeader('Content-Length', selection.length.toString())
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (selection.partial) res.setHeader('Content-Range', `bytes ${selection.start}-${selection.end}/${file.sizeBytes}`)
}

function guardTransfer(length: bigint, verify: Verify) {
  let seen = BigInt(0)
  const checkpoint = leaseCheckpoint(verify)
  return new Transform({
    transform: threeArgumentCallback(([chunk, , callback]: [Buffer, BufferEncoding, TransformCallback]) => {
      seen += BigInt(chunk.length)
      if (seen > length) return callback(unavailable())
      const check = checkpoint(chunk.length)
      if (!check) return callback(null, chunk)
      void check.then(() => callback(null, chunk), callback)
    }),
    flush(callback) {
      if (seen !== length) return callback(unavailable())
      void verify().then(() => callback(), callback)
    },
  })
}

async function transferInput(res: Response, { source, selection, verify, abort, buffered }: {
  source: Source; selection: Selection; verify: Verify; abort: AbortController; buffered: Buffer | undefined
}) {
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)])
  const origin = buffered ? bufferedOrigin(buffered, selection) : await openOrigin(source, { selection, signal })
  try {
    if (!buffered) validateOrigin(origin, { selection, total: source.file.sizeBytes })
    await abortable(verify(), signal)
    setInputHeaders(res, { file: source.file, selection })
    const guard = guardTransfer(selection.length, verify)
    // WHY: A stalled origin must not keep a revoked or expired lease open indefinitely.
    const timer = setInterval(() => { void verify().catch(() => { abort.abort() }) }, LEASE_CHECK_MS)
    timer.unref()
    try {
      await pipeline(origin.body, guard, res, { signal })
    } finally {
      clearInterval(timer)
    }
  } finally {
    origin.close()
  }
}

export async function serveInput(http: { req: Request; res: Response }, access: InputLease): Promise<void> {
  const abort = new AbortController()
  const onClose = () => { if (!http.res.writableFinished) abort.abort() }
  http.res.once('close', onClose)
  let releaseCapture: (() => void) | undefined
  try {
    const first = await restrictedLease(access)
    const verify = verifySource(first, access)
    const file = first.file
    const selection = requestedSelection(http, file.sizeBytes)
    const account = await prisma.connectedAccount.findFirst({
      where: { id: file.connectedAccountId, userId: file.userId, provider: file.provider, status: 'connected' },
    })
    if (!account || abort.signal.aborted) throw unavailable()
    const source = { file, account }
    let buffered: Buffer | undefined
    if (await offerInput(http.res, { file, leaseExpiresAt: first.leaseExpiresAt, check: verify,
      range: selection.partial ? `bytes=${selection.start}-${selection.end}` : undefined })) return
    if (needsCapture(first)) {
      releaseCapture = await acquireCaptureSlot(abort.signal)
      buffered = await captureAndIndex(source, { abort: abort.signal, verify })
    }
    await transferInput(http.res, { source, selection, verify, abort, buffered })
  } finally {
    releaseCapture?.()
    http.res.off('close', onClose)
  }
}
