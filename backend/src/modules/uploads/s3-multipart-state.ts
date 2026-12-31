import type { UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'

export type Manifest = { key: string; etags: string[]; checksums: string[]; unreported?: true; requestFingerprint?: string }
export type S3Progress = { status: 'uploading' | 'completed'; offset: string; partSize?: number }
export type LockedSession = UploadSession & { s3UpdatedAt: Date }

export const busyError = () =>
  new HttpError(
    HTTP.CONFLICT,
    'UPLOAD_SESSION_BUSY',
    'A request is already working on this upload.',
  )
export const expiredError = () =>
  new HttpError(
    HTTP.GONE,
    'UPLOAD_SESSION_EXPIRED',
    'This multipart upload is unavailable. Start a new upload.',
  )
export const upstreamError = () =>
  new HttpError(
    HTTP.BAD_GATEWAY,
    'S3_MULTIPART_FAILED',
    'The storage provider could not process this multipart upload. Retry the upload.',
  )

export function scoped(session: UploadSession) {
  return { id: session.id, userId: session.userId }
}

export function snapshot(session: UploadSession) {
  return {
    ...scoped(session),
    status: session.status,
    s3UpdatedAt: session.s3UpdatedAt,
    s3Offset: session.s3Offset,
  }
}

export function nextTimestamp(previous: Date | null) {
  return new Date(Math.max(Date.now(), (previous?.getTime() ?? 0) + 1))
}

export function isFreshBusy(session: UploadSession) {
  return (
    session.status === 's3_busy' &&
    (session.s3UpdatedAt?.getTime() ?? 0) > Date.now() - UPLOAD_LEASE_MS
  )
}

export function partSizeOf(session: UploadSession) {
  const size = session.s3PartSize
  if (size === null || size <= 0) throw expiredError()
  return size
}

export function hasUploadId(id: string | null | undefined): id is string {
  return typeof id === 'string' && id !== ''
}

export function uploadIdOf(session: UploadSession) {
  if (!hasUploadId(session.s3UploadId)) throw expiredError()
  return session.s3UploadId
}

export function progress(session: UploadSession): S3Progress {
  return session.status === 'completed'
    ? { status: 'completed', offset: String(session.sizeBytes) }
    : { status: 'uploading', offset: String(session.s3Offset), partSize: partSizeOf(session) }
}

export function initReceipt({ s3Parts }: Pick<UploadSession, 's3Parts'>) {
  if (s3Parts === null || typeof s3Parts !== 'object' || Array.isArray(s3Parts)) return undefined
  return typeof s3Parts.requestFingerprint === 'string'
    ? { requestFingerprint: s3Parts.requestFingerprint }
    : undefined
}

export function manifestOf(session: UploadSession): Manifest {
  const manifest = session.s3Parts
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest))
    throw expiredError()
  const { key, etags, checksums } = manifest
  if (
    typeof key !== 'string' ||
    !key ||
    !Array.isArray(etags) ||
    !etags.every((etag) => typeof etag === 'string') ||
    !validChecksums(checksums, etags.length)
  )
    throw expiredError()
  return { key, etags, checksums, ...initReceipt(session), ...(manifest.unreported === true && { unreported: true }) }
}

function validChecksums(value: unknown, count: number): value is string[] {
  return Array.isArray(value) && value.length === count && value.every((checksum) => typeof checksum === 'string')
}

export function hasFinalPart(session: UploadSession, manifest: Manifest) {
  const NO_PARTS = 0n
  const ONE_PART = 1n
  const partSize = BigInt(partSizeOf(session))
  const parts = BigInt(manifest.etags.length)
  return parts > NO_PARTS && parts * partSize >= session.sizeBytes &&
    (parts - ONE_PART) * partSize < session.sizeBytes
}

export function isActiveMultipart(session: UploadSession) {
  return session.status === 's3_multipart' || session.status === 's3_busy'
}

function canClaim(session: UploadSession, cancel: boolean) {
  return isActiveMultipart(session) && !isFreshBusy(session) &&
    (cancel || (session.cancelRequestedAt === null && hasUploadId(session.s3UploadId)))
}

export async function claim(session: UploadSession, { cancel = false } = {}) {
  if (!canClaim(session, cancel)) return null
  const token = nextTimestamp(session.s3UpdatedAt)
  // WHY: On a crash or ambiguous abort, the cancellation worker must retry after the lease, not after full expiry.
  const cancelRequestedAt = cancel ? (session.cancelRequestedAt ?? token) : null
  const { count } = await prisma.uploadSession.updateMany({
    where: { ...snapshot(session), cancelRequestedAt: session.cancelRequestedAt ?? null },
    data: { status: 's3_busy', s3UpdatedAt: token, cancelRequestedAt },
  })
  return count ? { ...session, status: 's3_busy', s3UpdatedAt: token, cancelRequestedAt } : null
}

export async function retireMultipartSession(session: UploadSession, { retainRequest = true } = {}) {
  const where = { ...snapshot(session), cancelRequestedAt: session.cancelRequestedAt }
  const receipt = retainRequest ? initReceipt(session) : undefined
  if (!receipt) return await prisma.uploadSession.deleteMany({ where })
  return await prisma.uploadSession.updateMany({
    where,
    data: {
      status: 'canceled',
      cancelRequestedAt: null,
      s3UpdatedAt: nextTimestamp(session.s3UpdatedAt),
      s3UploadId: null,
      s3Parts: receipt,
    },
  })
}

export async function release(
  session: UploadSession,
  { offset = session.s3Offset, manifest }: { offset?: bigint; manifest?: Manifest } = {},
) {
  const result = await prisma.uploadSession.updateMany({
    where: snapshot(session),
    data: {
      status: 's3_multipart',
      s3Offset: offset,
      s3UpdatedAt: nextTimestamp(session.s3UpdatedAt),
      ...(manifest ? { s3Parts: manifest } : {}),
    },
  })
  return result.count
}

export async function reload(session: UploadSession) {
  const latest = await prisma.uploadSession.findFirst({ where: scoped(session) })
  if (!latest) throw expiredError()
  return latest
}
