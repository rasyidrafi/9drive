import type { File, MediaJob } from '@prisma/client'
import type { Request, Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { assertOriginalPreviewAllowed } from '../verification/restrictions.js'
import { provider } from '../compression/provider.js'
import { inspectVersion } from '../renditions/source.js'
import { sameValidatorGeneration, sourcePin } from '../s3/source-condition.js'
import { signedInput } from '../workers/signed-input.js'
import { checkLease } from './scheduler.js'
import { databaseTime } from './scheduler-lease.js'
import { leaseDigest } from './types.js'
import type { WorkerIdentity } from './types.js'

type Job = MediaJob & { file: File }
type InputLease = { worker: WorkerIdentity; id: string; lease: string }
const MAX_RANGE_HEADER_LENGTH = 128
const ZERO = BigInt(0)
const ONE = BigInt(1)
const SOURCE_INSPECTION_TIMEOUT_MS = 15_000
const MAX_SOURCE_ETAG_LENGTH = 1024

function rangeBounds(match: RegExpExecArray, total: bigint): [bigint, bigint] {
  if (!match[1]) {
    const suffix = BigInt(match[2])
    if (suffix === ZERO) throw invalidRange(total)
    return [suffix >= total ? ZERO : total - suffix, total - ONE]
  }
  const start = BigInt(match[1])
  let end = match[2] ? BigInt(match[2]) : total - ONE
  if (start >= total || end < start) throw invalidRange(total)
  if (end >= total) end = total - ONE
  return [start, end]
}

function selection(header: string | undefined, total: bigint): string | undefined {
  if (header === undefined) return undefined
  if (header.length > MAX_RANGE_HEADER_LENGTH || total <= ZERO) throw invalidRange(total)
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match || (!match[1] && !match[2])) throw invalidRange(total)
  const [start, end] = rangeBounds(match, total)
  return `bytes=${start}-${end}`
}

function invalidRange(_total: bigint) {
  return new HttpError(HTTP.RANGE_NOT_SATISFIABLE, 'MEDIA_INVALID_RANGE', 'The requested range is not satisfiable.')
}

function sameFile(first: File, current: File) {
  return first.id === current.id && first.userId === current.userId && first.connectedAccountId === current.connectedAccountId &&
    first.provider === current.provider && first.providerFileId === current.providerFileId && first.sizeBytes === current.sizeBytes &&
    first.mimeType === current.mimeType && first.checksum === current.checksum
}

function sameSource(first: Job, current: Job) {
  return first.id === current.id && first.task === current.task && first.sourceVersion === current.sourceVersion &&
    sameFile(first.file, current.file)
}

function sourceChanged(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'MEDIA_SOURCE_CHANGED', 'The media source has changed.')
}

function sourceInspectionDeadline(signal?: AbortSignal) {
  const controller = new AbortController()
  let cleanupAbort: () => void = () => undefined
  if (signal !== undefined) {
    const source = signal
    if (source.aborted) {
      controller.abort(source.reason)
      return { signal: controller.signal, dispose: () => undefined }
    }
    const onAbort = () => controller.abort(source.reason ?? new Error('Source inspection was cancelled.'))
    source.addEventListener('abort', onAbort, { once: true })
    cleanupAbort = () => source.removeEventListener('abort', onAbort)
  }
  const timer = setTimeout(() => controller.abort(new Error('Source inspection timed out.')), SOURCE_INSPECTION_TIMEOUT_MS)
  timer.unref()
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      cleanupAbort()
    },
  }
}

function requestCancellation(res: Response) {
  const controller = new AbortController()
  const onClose = () => controller.abort(new Error('Response closed'))
  if (typeof res.once === 'function') res.once('close', onClose)
  return {
    signal: controller.signal,
    isClosed: () => controller.signal.aborted || res.destroyed === true,
    dispose: () => {
      if (typeof res.removeListener === 'function') res.removeListener('close', onClose)
    },
  }
}

export async function inspectMediaSource(job: Job, signal?: AbortSignal): Promise<string> {
  if (job.file.provider !== 's3') throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'MEDIA_DIRECT_INPUT_UNAVAILABLE', 'Direct media input is unavailable for this provider.')
  const source = await prisma.file.findFirst({
    where: { id: job.file.id, userId: job.userId, status: 'active', deletedAt: null },
    include: { connectedAccount: true },
  })
  if (!source || !sameFile(job.file, source)) throw sourceChanged()
  await assertOriginalPreviewAllowed(source)
  const deadline = sourceInspectionDeadline(signal)
  let info: Awaited<ReturnType<typeof inspectVersion>>
  try {
    info = await inspectVersion(source, {
      store: provider(source), total: source.sizeBytes, length: source.sizeBytes, signal: deadline.signal,
    }).catch((error: unknown) => {
      // WHY: A changed storage validator is an input failure. HTTP 409 tells the worker its lease is already gone.
      if (error instanceof HttpError && error.code === 'RENDITION_SOURCE_CHANGED') {
        throw new HttpError(HTTP.BAD_GATEWAY, 'MEDIA_INPUT_UNAVAILABLE', 'The storage source could not be verified.')
      }
      throw error
    })
  } finally {
    deadline.dispose()
  }
  if (info.etag.length > MAX_SOURCE_ETAG_LENGTH) throw sourceChanged()
  return sourcePin(info, { digest: source.contentSha256 })
}

export async function verifyMediaSource(job: Job): Promise<void> {
  if (job.sourceEtag === null || job.sourceEtag === '') throw sourceChanged()
  const fresh = await inspectMediaSource(job)
  /* WHY: A dated pin and a synthesized strong ETag can name the same
   * generation; the digest-bound equivalence decides, not string equality. */
  if (fresh !== job.sourceEtag &&
      !sameValidatorGeneration({ first: job.sourceEtag, second: fresh, digest: job.file.contentSha256 ?? undefined })) {
    throw sourceChanged()
  }
}

async function pinSource({ access, initial, etag }: { access: InputLease; initial: Job; etag: string }): Promise<Job> {
  return await prisma.$transaction(async tx => {
    const job = await checkLease(tx, access)
    const repin = job.sourceEtag !== null && job.sourceEtag !== etag &&
      sameValidatorGeneration({ first: job.sourceEtag, second: etag, digest: job.file.contentSha256 ?? undefined })
    if (!sameSource(initial, job) || (job.sourceEtag !== null && job.sourceEtag !== etag && !repin)) throw sourceChanged()
    const now = await databaseTime(tx)
    const updated = await tx.mediaJob.updateMany({ where: {
      id: job.id, userId: job.userId, fileId: job.fileId, status: 'leased', workerId: access.worker.id,
      leaseHash: leaseDigest(access.lease), leaseExpiresAt: { gt: now }, sourceVersion: job.sourceVersion,
      OR: [{ sourceEtag: null }, { sourceEtag: etag }, ...(job.sourceEtag !== null ? [{ sourceEtag: job.sourceEtag }] : [])],
    }, data: { sourceEtag: etag } })
    if (updated.count !== 1) throw sourceChanged()
    return { ...job, sourceEtag: etag }
  })
}

function requestedRange({ req, res }: { req: Request; res: Response }, size: bigint) {
  try { return selection(req.headers.range, size) } catch (error) {
    res.setHeader('Content-Range', `bytes */${size}`)
    throw error
  }
}

async function authorizedInputLease({ access, cancellation }: {
  access: InputLease; cancellation: ReturnType<typeof requestCancellation>
}) {
  const job = await prisma.$transaction(tx => checkLease(tx, access))
  if (cancellation.isClosed()) return undefined
  await assertOriginalPreviewAllowed(job.file)
  return cancellation.isClosed() ? undefined : job
}

async function pinnedInputSource({ access, initial, etag, cancellation }: {
  access: InputLease; initial: Job; etag: string; cancellation: ReturnType<typeof requestCancellation>
}) {
  if (cancellation.isClosed()) return undefined
  const pinned = await pinSource({ access, initial, etag })
  return cancellation.isClosed() ? undefined : pinned
}

async function signedTicket({ pinned, range, etag, cancellation }: {
  pinned: Job; range: string | undefined; etag: string; cancellation: ReturnType<typeof requestCancellation>
}) {
  if (cancellation.isClosed()) return undefined
  const ticket = await signedInput({ file: pinned.file, leaseExpiresAt: pinned.leaseExpiresAt, range, etag }).catch(() => null)
  if (!ticket) throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'MEDIA_DIRECT_INPUT_UNAVAILABLE', 'Direct media input is unavailable for this provider.')
  return cancellation.isClosed() ? undefined : ticket
}

async function currentInputMatches({ access, pinned, etag, cancellation }: {
  access: InputLease; pinned: Job; etag: string; cancellation: ReturnType<typeof requestCancellation>
}) {
  const current = await prisma.$transaction(tx => checkLease(tx, access))
  if (cancellation.isClosed()) return false
  if (!sameSource(pinned, current) || current.sourceEtag !== etag) throw sourceChanged()
  await assertOriginalPreviewAllowed(current.file)
  return !cancellation.isClosed()
}

async function serveCancellableInput({ req, res, access, cancellation }: {
  req: Request; res: Response; access: InputLease; cancellation: ReturnType<typeof requestCancellation>
}) {
  const first = await authorizedInputLease({ access, cancellation })
  if (!first) return
  const range = requestedRange({ req, res }, first.file.sizeBytes)
  const etag = await inspectMediaSource(first, cancellation.signal)
  const pinned = await pinnedInputSource({ access, initial: first, etag, cancellation })
  if (!pinned) return
  const ticket = await signedTicket({ pinned, range, etag, cancellation })
  if (!ticket) return
  if (!await currentInputMatches({ access, pinned, etag, cancellation })) return
  res.set({ 'Cache-Control': 'private, no-store', 'X-9Drive-Input': 's3' }).json(ticket)
}

export async function serveInput({ req, res }: { req: Request; res: Response }, access: InputLease): Promise<void> {
  const cancellation = requestCancellation(res)
  try {
    await serveCancellableInput({ req, res, access, cancellation })
  } catch (error) {
    if (!cancellation.isClosed()) throw error
  } finally {
    cancellation.dispose()
  }
}
