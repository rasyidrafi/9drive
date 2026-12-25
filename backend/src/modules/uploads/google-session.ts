import type { UploadSession } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { uploadPublication } from './publication.js'
import { HttpError } from '../../utils/http-error.js'
import { createAuditLog } from '../../utils/audit.js'
import { getAuthedGoogleClient, syncGoogleQuota } from '../google/google.service.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'
import { enqueueInTransaction } from '../media/queue.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'

const googleFile = z.object({ id: z.string().min(1), name: z.string().optional(), mimeType: z.string().optional(), md5Checksum: z.string().max(191).nullish() })

// s3UpdatedAt predates Google leasing; it is a generic per-session fencing
// token here. A provider request times out before its lease can be reclaimed.
export const GOOGLE_OPERATION_MS = 10 * 60_000
const googleSnapshot = (session: UploadSession) => ({
  id: session.id, userId: session.userId, status: session.status, s3UpdatedAt: session.s3UpdatedAt,
})

export async function claimGoogleSession(session: UploadSession, allowCancelPending = false) {
  if (!['uploading', 'google_busy'].includes(session.status)) return null
  if (!allowCancelPending && session.cancelRequestedAt) return null
  if (session.status === 'google_busy' && (session.s3UpdatedAt?.getTime() ?? 0) > Date.now() - UPLOAD_LEASE_MS) return null
  const token = new Date(Math.max(Date.now(), (session.s3UpdatedAt?.getTime() ?? 0) + 1))
  const claim = await prisma.uploadSession.updateMany({
    where: { ...googleSnapshot(session), cancelRequestedAt: session.cancelRequestedAt ?? null }, data: { status: 'google_busy', s3UpdatedAt: token },
  })
  return claim.count ? { ...session, status: 'google_busy', s3UpdatedAt: token } : null
}

export async function releaseGoogleSession(session: UploadSession) {
  await prisma.uploadSession.updateMany({ where: googleSnapshot(session), data: { status: 'uploading' } })
}

export async function cancelClaimedGoogleSession(session: UploadSession) {
  const result = await prisma.uploadSession.deleteMany({ where: googleSnapshot(session) })
  if (!result.count) throw new HttpError(409, 'UPLOAD_SESSION_BUSY', 'This upload is busy. Retry or query status.')
}

export async function googleLease(session: UploadSession, allowCancelPending = false): Promise<UploadSession | 'completed' | 'canceled'> {
  const locked = await claimGoogleSession(session, allowCancelPending)
  if (locked) return locked
  const latest = await prisma.uploadSession.findFirst({ where: { id: session.id, userId: session.userId } })
  if (!latest) return 'canceled'
  if (latest.status === 'completed') return 'completed'
  throw new HttpError(409, 'UPLOAD_SESSION_BUSY', 'This upload is busy. Retry or query status.')
}

export async function googleToken(session: UploadSession) {
  if (!session.targetConnectedAccountId) throw new HttpError(409, 'ACCOUNT_DISCONNECTED', 'Storage was disconnected.')
  const account = await prisma.connectedAccount.findFirstOrThrow({
    where: { id: session.targetConnectedAccountId, userId: session.userId, status: 'connected' },
  })
  const auth = await getAuthedGoogleClient(account)
  const token = await auth.getAccessToken()
  return { account, authorization: `Bearer ${token.token}` }
}

export function googleDeadline(session: UploadSession) {
  const remaining = session.s3UpdatedAt!.getTime() + GOOGLE_OPERATION_MS - Date.now()
  return remaining <= 0 ? AbortSignal.abort() : AbortSignal.timeout(remaining)
}

export function googleQuery(session: UploadSession, authorization: string, signal: AbortSignal) {
  return fetch(session.googleSessionUri!, {
    method: 'PUT', headers: { Authorization: authorization, 'Content-Range': `bytes */${session.sizeBytes}`, 'Content-Length': '0' }, signal,
  })
}

export async function finishGoogleUpload(session: UploadSession, accountId: string, response: Response) {
  const { file, first } = await commitGoogleSession(session, accountId, response)
  if (first) {
    void syncGoogleQuota(accountId).catch(() => console.warn('[upload] quota sync failed'))
    await createAuditLog(session.userId, 'UPLOAD_FILE', 'file', file.id, { name: file.name, size: String(file.sizeBytes) })
  }
  return file
}

export async function cancelGoogleUpload(session: UploadSession): Promise<'completed' | 'canceled'> {
  const locked = await googleLease(session, true)
  if (typeof locked === 'string') return locked
  let done = false
  let deleteUncertain = false
  try {
    const { account, authorization } = await googleToken(locked)
    const signal = googleDeadline(locked)
    const query = await googleQuery(locked, authorization, signal)
    if (query.ok) {
      await finishGoogleUpload(locked, account.id, query)
      done = true
      return 'completed'
    }
    if (query.status === 308) {
      deleteUncertain = true
      const canceled = await fetch(locked.googleSessionUri!, { method: 'DELETE', headers: { Authorization: authorization }, signal })
      deleteUncertain = false
      if (!canceled.ok && ![404, 410, 499, 405, 501].includes(canceled.status)) {
        throw new HttpError(502, 'UPLOAD_CANCEL_FAILED', 'Could not cancel the storage provider session.')
      }
      // Drive does not document cancellation; when DELETE is unsupported an
      // incomplete, unreferenced session naturally expires. Recheck first.
      const after = await googleQuery(locked, authorization, signal)
      if (after.ok) {
        await finishGoogleUpload(locked, account.id, after)
        done = true
        return 'completed'
      }
      if (after.status !== 308 && ![404, 410, 499].includes(after.status)) {
        throw new HttpError(502, 'UPLOAD_CANCEL_FAILED', 'Could not confirm the upload state.')
      }
      // A missing session after a missing/unsupported DELETE is ambiguous:
      // completion may have raced and the metadata may no longer be visible.
      if ([404, 410].includes(after.status) && !canceled.ok && canceled.status !== 499) {
        throw new HttpError(502, 'UPLOAD_CANCEL_FAILED', 'Could not confirm whether the upload completed.')
      }
    } else if (query.status !== 499) {
      // Expiry or a missing URI is not proof that no file was committed.
      throw new HttpError(502, 'UPLOAD_CANCEL_FAILED', 'Could not query the storage provider.')
    }
    await cancelClaimedGoogleSession(locked)
    done = true
    return 'canceled'
  } finally {
    if (!done && !deleteUncertain) await releaseGoogleSession(locked).catch(() => undefined)
  }
}

// A status check after a lost response can be the first time we learn that
// Google committed the upload. Publish the file and session together, whether
// completion was reported by the final chunk or by the status endpoint.
export async function commitGoogleSession(session: UploadSession, accountId: string, response: Response) {
  const parsed = googleFile.safeParse(await response.json().catch(() => null))
  if (!parsed.success) throw new HttpError(502, 'UPLOAD_METADATA_MISSING', 'Could not confirm the uploaded file.')
  const metadata = parsed.data
  const source = { userId: session.userId, provider: 'google_drive', connectedAccountId: accountId, providerFileId: metadata.id }
  return prisma.$transaction(async tx => {
    const claim = await tx.uploadSession.updateMany({
      where: { ...googleSnapshot(session), targetConnectedAccountId: accountId, status: 'google_busy' },
      data: { status: 'completed', cancelRequestedAt: null, completedAt: new Date(), googleSessionUri: null },
    })
    if (!claim.count) {
      const current = await tx.uploadSession.findFirst({ where: { id: session.id, userId: session.userId }, select: { status: true } })
      if (current?.status !== 'completed') throw new HttpError(409, 'UPLOAD_SESSION_CLOSED', 'Upload session is closed.')
    }
    const existing = await tx.file.findFirst({ where: source })
    if (existing) {
      // Provider sync can win the race with the first completion response.
      const publication = await uploadPublication(tx)
      if (claim.count && publication.uploadedAt && !existing.uploadedAt) {
        await tx.file.updateMany({ where: { id: existing.id, uploadedAt: null }, data: publication })
      }
      // A sync may already have published the file; enqueue idempotently even
      // when this is a replay of a previously acknowledged completion.
      await enqueueInTransaction(tx, existing, 50)
      // Only the completion that actually publishes a synced race triggers
      // automatic compression; a replay is not a new publication.
      if (claim.count) await enqueueAutomaticInTransaction(tx, existing)
      return { file: existing, first: Boolean(claim.count) }
    }
    if (!claim.count) throw new HttpError(409, 'UPLOAD_SESSION_CLOSED', 'Upload session is closed.')
    const file = await tx.file.create({ data: {
      ...source, ...await uploadPublication(tx), folderId: session.folderId, localPlacement: true, name: metadata.name || session.fileName,
      mimeType: metadata.mimeType || session.mimeType, sizeBytes: session.sizeBytes, checksum: metadata.md5Checksum ?? null,
    } })
    await enqueueInTransaction(tx, file, 50)
    await enqueueAutomaticInTransaction(tx, file)
    return { file, first: true }
  })
}
