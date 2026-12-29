import { enqueueRecoveryInTransaction, recoveryEnabled } from '../recovery/job.js'
import { HTTP } from '../../utils/http-status.js'
import type { ConnectedAccount, File, Prisma, UploadSession } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { UPLOAD_MEDIA_PRIORITY, resumablePublication } from './publication.js'
import { HttpError } from '../../utils/http-error.js'
import { createAuditLog } from '../../utils/audit.js'
import { getAuthedGoogleClient, syncGoogleQuota } from '../google/google.service.js'
import { googleUploadLocation } from '../google/upload-session-url.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'
import { enqueueInTransaction } from '../media/queue.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'

const CHECKSUM_MAX_LENGTH = 191
const RESUME_INCOMPLETE = 308
const SESSION_CANCELED = 499
const METHOD_NOT_ALLOWED = 405
const NOT_IMPLEMENTED = 501
const ABSENT_SESSION_STATUSES: readonly number[] = [HTTP.NOT_FOUND, HTTP.GONE]
const CANCELED_OR_ABSENT_STATUSES = [...ABSENT_SESSION_STATUSES, SESSION_CANCELED]
const ACCEPTED_DELETE_STATUSES = [...CANCELED_OR_ABSENT_STATUSES, METHOD_NOT_ALLOWED, NOT_IMPLEMENTED]
const googleFile = z.object({ id: z.string().min(1), name: z.string().optional(), mimeType: z.string().optional(), md5Checksum: z.string().max(CHECKSUM_MAX_LENGTH).nullish() })

// WHY: s3UpdatedAt fences Google requests too; the request deadline precedes lease expiry.
export const GOOGLE_OPERATION_MS = 600_000
const googleSnapshot = (session: UploadSession) => ({
  id: session.id, userId: session.userId, status: session.status, s3UpdatedAt: session.s3UpdatedAt,
})
const googleClaimSnapshot = (session: UploadSession) => ({
  ...googleSnapshot(session), cancelRequestedAt: session.cancelRequestedAt ?? null,
})

export async function claimGoogleSession(session: UploadSession, allowCancelPending = false) {
  if (!['uploading', 'google_busy'].includes(session.status)) return null
  const lastClaimMs = session.s3UpdatedAt?.getTime() ?? 0
  if (!allowCancelPending && session.cancelRequestedAt) return null
  if (session.status === 'google_busy' && lastClaimMs > Date.now() - UPLOAD_LEASE_MS) return null
  const token = new Date(Math.max(Date.now(), lastClaimMs + 1))
  const claim = await prisma.uploadSession.updateMany({
    where: googleClaimSnapshot(session), data: { status: 'google_busy', s3UpdatedAt: token },
  })
  return claim.count ? { ...session, status: 'google_busy', s3UpdatedAt: token } : null
}

export async function releaseGoogleSession(session: UploadSession) {
  await prisma.uploadSession.updateMany({ where: googleSnapshot(session), data: { status: 'uploading' } })
}

export async function cancelClaimedGoogleSession(session: UploadSession) {
  const result = await prisma.uploadSession.deleteMany({ where: googleSnapshot(session) })
  if (!result.count) throw new HttpError(HTTP.CONFLICT, 'UPLOAD_SESSION_BUSY', 'This upload is busy. Retry or query status.')
}

export async function googleLease(session: UploadSession, allowCancelPending = false) {
  const locked = await claimGoogleSession(session, allowCancelPending)
  if (locked) return locked
  const latest = await prisma.uploadSession.findFirst({ where: { id: session.id, userId: session.userId } })
  if (!latest) return 'canceled'
  if (latest.status === 'completed') return 'completed'
  throw new HttpError(HTTP.CONFLICT, 'UPLOAD_SESSION_BUSY', 'This upload is busy. Retry or query status.')
}

export async function googleAuthorization(account: ConnectedAccount) {
  const auth = await getAuthedGoogleClient(account)
  const { token } = await auth.getAccessToken()
  if (token == null || token === '') throw new HttpError(HTTP.BAD_GATEWAY, 'UPLOAD_AUTH_FAILED', 'Storage authorization unavailable.')
  return `Bearer ${token}`
}

export async function googleToken(session: UploadSession) {
  if (typeof session.targetConnectedAccountId !== 'string' || session.targetConnectedAccountId === '') throw new HttpError(HTTP.CONFLICT, 'ACCOUNT_DISCONNECTED', 'Storage was disconnected.')
  const account = await prisma.connectedAccount.findFirstOrThrow({
    where: { id: session.targetConnectedAccountId, userId: session.userId, status: 'connected' },
  })
  return { account, authorization: await googleAuthorization(account) }
}

export function googleDeadline(session: { s3UpdatedAt: Date }) {
  const remaining = session.s3UpdatedAt.getTime() + GOOGLE_OPERATION_MS - Date.now()
  return remaining <= 0 ? AbortSignal.abort() : AbortSignal.timeout(remaining)
}

export function requireGoogleSessionUrl(value: unknown): string {
  const uri = googleUploadLocation(value)
  if (uri === null) throw new HttpError(HTTP.BAD_GATEWAY, 'INVALID_UPLOAD_SESSION', 'Upload session unavailable.')
  return uri
}

export function discardUploadResponse(response: Response) {
  void response.body?.cancel().catch(() => undefined)
}

type QueryOptions = { authorization: string; signal: AbortSignal }

export async function googleQuery(session: UploadSession, { authorization, signal }: QueryOptions) {
  const response = await fetch(requireGoogleSessionUrl(session.googleSessionUri), {
    method: 'PUT', redirect: 'manual',
    headers: { Authorization: authorization, 'Content-Range': `bytes */${session.sizeBytes}`, 'Content-Length': '0' }, signal,
  })
  // WHY: Only a completed session has file metadata that publication needs to consume.
  if (!response.ok) discardUploadResponse(response)
  return response
}

type GoogleCompletion = { accountId: string; response: Response }

export async function finishGoogleUpload(session: UploadSession, completion: GoogleCompletion) {
  const { accountId } = completion
  const { file, first } = await commitGoogleSession(session, completion)
  if (first) {
    void syncGoogleQuota(accountId).catch(() => console.warn('[upload] quota sync failed'))
    await createAuditLog(session.userId, { action: 'UPLOAD_FILE', entityType: 'file', entityId: file.id, metadata: { name: file.name, size: String(file.sizeBytes) } })
  }
  return file
}

function confirmGoogleCancellation(after: Response, canceled: Response) {
  if (after.status !== RESUME_INCOMPLETE && !CANCELED_OR_ABSENT_STATUSES.includes(after.status)) {
    throw new HttpError(HTTP.BAD_GATEWAY, 'UPLOAD_CANCEL_FAILED', 'Could not confirm the upload state.')
  }
  // WHY: After an unsupported or missing DELETE, an absent session may mean completion raced cancellation.
  if (ABSENT_SESSION_STATUSES.includes(after.status) && !canceled.ok && canceled.status !== SESSION_CANCELED) {
    throw new HttpError(HTTP.BAD_GATEWAY, 'UPLOAD_CANCEL_FAILED', 'Could not confirm whether the upload completed.')
  }
}

async function resolveGoogleCancellation(
  session: UploadSession & { s3UpdatedAt: Date },
  options: { authorization: string; cancellation: { retainLease: boolean } },
) {
  const { authorization, cancellation } = options
  const signal = googleDeadline(session)
  const uri = requireGoogleSessionUrl(session.googleSessionUri)
  const query = await googleQuery(session, { authorization, signal })
  if (query.ok) return query
  if (query.status === SESSION_CANCELED) return null
  // WHY: Expiry or a missing URI does not prove that no file was committed.
  if (query.status !== RESUME_INCOMPLETE) {
    throw new HttpError(HTTP.BAD_GATEWAY, 'UPLOAD_CANCEL_FAILED', 'Could not query the storage provider.')
  }
  cancellation.retainLease = true
  const canceled = await fetch(uri, { method: 'DELETE', redirect: 'manual', headers: { Authorization: authorization }, signal })
  discardUploadResponse(canceled)
  cancellation.retainLease = false
  if (!canceled.ok && !ACCEPTED_DELETE_STATUSES.includes(canceled.status)) {
    throw new HttpError(HTTP.BAD_GATEWAY, 'UPLOAD_CANCEL_FAILED', 'Could not cancel the storage provider session.')
  }
  const after = await googleQuery(session, { authorization, signal })
  if (after.ok) return after
  confirmGoogleCancellation(after, canceled)
  return null
}

export async function cancelGoogleUpload(session: UploadSession): Promise<'completed' | 'canceled'> {
  const locked = await googleLease(session, true)
  if (typeof locked === 'string') return locked
  const cancellation = { retainLease: false }
  try {
    const { account, authorization } = await googleToken(locked)
    const completion = await resolveGoogleCancellation(locked, { authorization, cancellation })
    if (completion) {
      await finishGoogleUpload(locked, { accountId: account.id, response: completion })
      return 'completed'
    }
    await cancelClaimedGoogleSession(locked)
    return 'canceled'
  } catch (error) {
    if (!cancellation.retainLease) await releaseGoogleSession(locked).catch(() => undefined)
    throw error
  }
}

function providerMetadata(value: string | undefined, fallback: string) {
  return value === '' ? fallback : value ?? fallback
}

async function publishExistingGoogleFile(tx: Prisma.TransactionClient, options: { file: File; first: boolean; session: UploadSession }) {
  const { file, first } = options
  if (first && !file.uploadedAt) {
    const publication = await resumablePublication(tx, options.session)
    await tx.file.updateMany({ where: { id: file.id, uploadedAt: null, contentSha256: null }, data: publication })
  }
  await enqueueRecoveryInTransaction(tx, { file, enabled: recoveryEnabled() })
  await enqueueInTransaction(tx, { file, priority: UPLOAD_MEDIA_PRIORITY })
  if (first) await enqueueAutomaticInTransaction(tx, file)
  return { file, first }
}

// WHY: A status check after a lost response can be the first evidence of completion.
export async function commitGoogleSession(session: UploadSession, { accountId, response }: GoogleCompletion) {
  const parsed = googleFile.safeParse(await response.json().catch(() => null))
  if (!parsed.success) throw new HttpError(HTTP.BAD_GATEWAY, 'UPLOAD_METADATA_MISSING', 'Could not confirm the uploaded file.')
  const metadata = parsed.data
  const source = { userId: session.userId, provider: 'google_drive', connectedAccountId: accountId, providerFileId: metadata.id }
  return await prisma.$transaction(async tx => {
    const claim = await tx.uploadSession.updateMany({
      where: { ...googleSnapshot(session), targetConnectedAccountId: accountId, status: 'google_busy' },
      data: { status: 'completed', cancelRequestedAt: null, completedAt: new Date(), googleSessionUri: null },
    })
    if (!claim.count) {
      const current = await tx.uploadSession.findFirst({ where: { id: session.id, userId: session.userId }, select: { status: true } })
      if (current?.status !== 'completed') throw new HttpError(HTTP.CONFLICT, 'UPLOAD_SESSION_CLOSED', 'Upload session is closed.')
    }
    const existing = await tx.file.findFirst({ where: source })
    if (existing) return await publishExistingGoogleFile(tx, { file: existing, first: Boolean(claim.count), session })
    if (!claim.count) throw new HttpError(HTTP.CONFLICT, 'UPLOAD_SESSION_CLOSED', 'Upload session is closed.')
    const file = await tx.file.create({ data: {
      ...source, ...await resumablePublication(tx, session), folderId: session.folderId, localPlacement: true, name: providerMetadata(metadata.name, session.fileName),
      mimeType: providerMetadata(metadata.mimeType, session.mimeType), sizeBytes: session.sizeBytes, checksum: metadata.md5Checksum ?? null,
    } })
    await enqueueRecoveryInTransaction(tx, { file, enabled: recoveryEnabled() })
    await enqueueInTransaction(tx, { file, priority: UPLOAD_MEDIA_PRIORITY })
    await enqueueAutomaticInTransaction(tx, file)
    return { file, first: true }
  })
}
