import type { UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { cancelGoogleUpload } from './google-session.js'
import { abortS3Multipart } from './s3-multipart.js'
import { recoverS3Session } from './s3-session.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'

/* DESIGN: Persist intent independently of the lease token/status: an in-flight writer
   can still publish a completed file, and a partial writer can release its
   lease without losing the cancellation request. */
type CancelResult = { status: 'completed' | 'canceled' } | { status: 'pending'; retryAfter: number }
const CANCEL_WRITE_ATTEMPTS = 4
const CANCEL_RETRY_SECONDS = 30
const MILLISECONDS_PER_SECOND = 1000

function retryAfter(session: UploadSession) {
  if (['google_busy', 's3_busy', 's3_sending'].includes(session.status)) {
    const remaining = (session.s3UpdatedAt?.getTime() ?? 0) + UPLOAD_LEASE_MS - Date.now()
    return Math.max(1, Math.ceil(remaining / MILLISECONDS_PER_SECOND))
  }
  return CANCEL_RETRY_SECONDS
}

async function persistPending(session: UploadSession | null): Promise<CancelResult> {
  let current = session
  for (let attempt = 0; attempt < CANCEL_WRITE_ATTEMPTS; attempt++) {
    if (!current) return { status: 'canceled' }
    if (current.status === 'completed') return { status: 'completed' }
    if (current.cancelRequestedAt) return { status: 'pending', retryAfter: retryAfter(current) }
    const saved = await prisma.uploadSession.updateMany({
      where: { id: current.id, userId: current.userId, status: current.status, s3UpdatedAt: current.s3UpdatedAt },
      data: { cancelRequestedAt: new Date() },
    })
    if (saved.count > 0) return { status: 'pending', retryAfter: retryAfter(current) }
    current = await prisma.uploadSession.findFirst({ where: { id: current.id, userId: current.userId } })
  }
  // WHY: A highly contended row is not evidence that cancellation was recorded.
  throw new Error('Could not persist the cancellation request.')
}

/* DESIGN: Safe to call from both HTTP DELETE and the recovery worker. Once a provider
   result is ambiguous, persist the request and report pending, never canceled. */
export async function requestUploadCancellation(session: UploadSession): Promise<CancelResult> {
  if (session.status === 'completed') return { status: 'completed' }
  try {
    if (session.s3PartSize != null) return { status: await abortS3Multipart(session) }
    if (Boolean(session.googleSessionUri)) return { status: await cancelGoogleUpload(session) }
    const result = await recoverS3Session(session, true)
    if (result !== 'uploading') return { status: result }
  } catch {
    /* WHY: The provider may still be processing the operation, or be temporarily
       unreachable. Retain recovery information and retry in the sweep. */
  }
  const current = await prisma.uploadSession.findFirst({ where: { id: session.id, userId: session.userId } })
  return await persistPending(current)
}
