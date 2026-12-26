import { finished } from 'node:stream/promises'
import { UploadPartCommand } from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import type { Request } from 'express'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { finalize } from './s3-multipart-completion.js'
import { isS3Error, type ProviderLease, withS3Upload } from './s3-multipart-provider.js'
import {
  busyError,
  claim,
  expiredError,
  hasFinalPart,
  hasUploadId,
  isFreshBusy,
  type LockedSession,
  type Manifest,
  manifestOf,
  partSizeOf,
  progress,
  release,
  reload,
  type S3Progress,
  snapshot,
  uploadIdOf,
  upstreamError,
} from './s3-multipart-state.js'

export { abortS3Multipart } from './s3-multipart-completion.js'
export {
  initS3Multipart,
  S3_MULTIPART_THRESHOLD,
  s3MultipartPartSize,
} from './s3-multipart-init.js'
export { recordUsage as recordS3Usage, reserveSpace as reserveS3Space, s3SpaceHolds } from './s3-multipart-space.js'

type S3ChunkResult = S3Progress & { code?: 'UPLOAD_OFFSET_MISMATCH' | 'UPLOAD_SESSION_BUSY' }

export async function getS3MultipartProgress(session: UploadSession): Promise<S3Progress> {
  if (session.status === 'completed') return progress(session)
  const manifest = manifestOf(session)
  if (!hasUploadId(session.s3UploadId)) {
    if (!isFreshBusy(session)) throw expiredError()
    return progress(session)
  }
  if (!hasFinalPart(session, manifest)) return progress(session)
  const locked = await claim(session)
  if (!locked) return progress(await reload(session))
  // WHY: Retain the lease for uncertain provider outcomes, not pre-dispatch failures.
  const provider = { started: false }
  try {
    return await withS3Upload(locked, {
      work: (lease) => {
        provider.started = true
        return finalize(locked, { ...lease, manifest })
      },
    })
  } finally {
    if (!provider.started) await release(locked).catch(() => undefined)
  }
}

type PartRange = { start: bigint; end: bigint }

function validatePart(
  req: Request,
  { session, start, end }: PartRange & { session: UploadSession },
) {
  const size = BigInt(partSizeOf(session))
  const next = start + size < session.sizeBytes ? start + size : session.sizeBytes
  if (start % size !== BigInt(0) || end + BigInt(1) !== next) {
    throw new HttpError(
      HTTP.BAD_REQUEST,
      'INVALID_CONTENT_RANGE',
      'Send exactly one aligned multipart chunk.',
    )
  }
  const length = next - start
  if (req.headers['content-length'] !== String(length)) {
    throw new HttpError(
      HTTP.BAD_REQUEST,
      'UPLOAD_SIZE_MISMATCH',
      'Content-Length must match the requested multipart chunk.',
    )
  }
  return { next, length, partNumber: Number(start / size) + 1 }
}

type PartAttempt = ReturnType<typeof validatePart> & {
  req: Request
  provider: { started: boolean }
}

async function sendPart(
  req: Request,
  {
    client,
    abortSignal,
    command,
    provider,
  }: ProviderLease & { command: UploadPartCommand; provider: PartAttempt['provider'] },
) {
  const interrupt = new AbortController()
  const signal = AbortSignal.any([abortSignal, interrupt.signal])
  const bodyDone = finished(req, { cleanup: true, signal })
  // WHY: Stream with backpressure, retaining the lease if the provider may still be processing the part.
  provider.started = true
  const uploaded = client.send(command, { abortSignal: signal })
  const [result] = await Promise.all([uploaded, bodyDone]).catch((error) => {
    interrupt.abort()
    if (isS3Error(error, { name: 'NoSuchUpload' })) throw expiredError()
    if (req.destroyed && !req.complete)
      throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH', 'Incomplete multipart chunk.')
    throw error
  })
  if (result.ETag === undefined || result.ETag === '') throw upstreamError()
  return result.ETag
}

async function acceptPart(
  locked: LockedSession,
  {
    lease,
    manifest,
    req,
    provider,
    partNumber,
    length,
    next,
  }: PartAttempt & { lease: ProviderLease; manifest: Manifest },
) {
  if (hasFinalPart(locked, manifest)) {
    provider.started = true
    return await finalize(locked, { ...lease, manifest })
  }
  const command = new UploadPartCommand({
    Bucket: lease.config.bucket,
    Key: manifest.key,
    UploadId: uploadIdOf(locked),
    PartNumber: partNumber,
    Body: req,
    ContentLength: Number(length),
  })
  const etag = await sendPart(req, { ...lease, command, provider })
  const updated = { ...manifest, etags: [...manifest.etags, etag] }
  if (next < locked.sizeBytes) {
    if (!(await release(locked, { offset: next, manifest: updated }))) throw busyError()
    return progress({ ...locked, s3Offset: next })
  }
  // WHY: Persist the final ETag before completion but withhold the final offset until publication commits.
  const saved = await prisma.uploadSession.updateMany({
    where: snapshot(locked),
    data: { s3Parts: updated },
  })
  if (!saved.count) throw busyError()
  return await finalize(locked, { ...lease, manifest: updated })
}

async function receivePart(
  req: Request,
  {
    session,
    start,
    end,
    requestSignal,
  }: PartRange & { session: UploadSession; requestSignal?: AbortSignal },
): Promise<S3ChunkResult> {
  if (session.status === 'completed') return progress(session)
  const part = validatePart(req, { session, start, end })
  if (start < session.s3Offset) return progress(session)
  if (start > session.s3Offset) return { ...progress(session), code: 'UPLOAD_OFFSET_MISMATCH' }
  if (!hasUploadId(session.s3UploadId) && !isFreshBusy(session)) throw expiredError()
  const locked = await claim(session)
  if (!locked) {
    const latest = await reload(session)
    return latest.status === 'completed' || start < latest.s3Offset
      ? progress(latest)
      : { ...progress(latest), code: 'UPLOAD_SESSION_BUSY' }
  }
  const provider = { started: false }
  try {
    const manifest = manifestOf(locked)
    return await withS3Upload(locked, {
      work: (lease) => acceptPart(locked, { ...part, req, lease, manifest, provider }),
      requestSignal,
    })
  } finally {
    if (!provider.started) await release(locked).catch(() => undefined)
  }
}

export async function receiveS3MultipartPart(
  req: Request,
  { session, start, end, requestSignal }: {
    session: UploadSession
    start: bigint
    end: bigint
    requestSignal?: AbortSignal
  },
): Promise<S3ChunkResult> {
  return await receivePart(req, { session, start, end, requestSignal })
}
