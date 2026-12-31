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

export async function inspectMediaSource(job: Job): Promise<string> {
  if (job.file.provider !== 's3') throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'MEDIA_DIRECT_INPUT_UNAVAILABLE', 'Direct media input is unavailable for this provider.')
  const source = await prisma.file.findFirst({
    where: { id: job.file.id, userId: job.userId, status: 'active', deletedAt: null },
    include: { connectedAccount: true },
  })
  if (!source || !sameFile(job.file, source)) throw sourceChanged()
  await assertOriginalPreviewAllowed(source)
  const info = await inspectVersion(source, {
    store: provider(source), total: source.sizeBytes, length: source.sizeBytes, signal: AbortSignal.timeout(SOURCE_INSPECTION_TIMEOUT_MS),
  }).catch((error: unknown) => {
    // WHY: A changed storage validator is an input failure. HTTP 409 tells the worker its lease is already gone.
    if (error instanceof HttpError && error.code === 'RENDITION_SOURCE_CHANGED') {
      throw new HttpError(HTTP.BAD_GATEWAY, 'MEDIA_INPUT_UNAVAILABLE', 'The storage source could not be verified.')
    }
    throw error
  })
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

export async function serveInput({ req, res }: { req: Request; res: Response }, access: InputLease): Promise<void> {
  const first = await prisma.$transaction(tx => checkLease(tx, access))
  await assertOriginalPreviewAllowed(first.file)
  const range = requestedRange({ req, res }, first.file.sizeBytes)
  const etag = await inspectMediaSource(first)
  const pinned = await pinSource({ access, initial: first, etag })
  const ticket = await signedInput({ file: pinned.file, leaseExpiresAt: pinned.leaseExpiresAt, range, etag }).catch(() => null)
  if (!ticket) throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'MEDIA_DIRECT_INPUT_UNAVAILABLE', 'Direct media input is unavailable for this provider.')
  const current = await prisma.$transaction(tx => checkLease(tx, access))
  if (!sameSource(pinned, current) || current.sourceEtag !== etag) throw sourceChanged()
  await assertOriginalPreviewAllowed(current.file)
  res.set({ 'Cache-Control': 'private, no-store', 'X-9Drive-Input': 's3' }).json(ticket)
}
