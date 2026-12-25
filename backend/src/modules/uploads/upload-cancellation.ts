import type { UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { cancelGoogleUpload } from './google-session.js'
import { abortS3Multipart } from './s3-multipart.js'
import { recoverS3Session } from './s3-session.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'

// Persist intent independently of the lease token/status: an in-flight writer
// can still publish a completed file, and a partial writer can release its
// lease without losing the cancellation request.
type CancelResult = { status: 'completed' | 'canceled' } | { status: 'pending'; retryAfter: number }

function retryAfter(session: UploadSession) {
  if (['google_busy', 's3_busy', 's3_sending'].includes(session.status)) {
    const remaining = (session.s3UpdatedAt?.getTime() ?? 0) + UPLOAD_LEASE_MS - Date.now()
    return Math.max(1, Math.ceil(remaining / 1000))
  }
  return 30
}

async function persistPending(session: UploadSession | null): Promise<CancelResult> {
  let current = session
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!current) return { status: 'canceled' }
    if (current.status === 'completed') return { status: 'completed' }
    if (current.cancelRequestedAt) return { status: 'pending', retryAfter: retryAfter(current) }
    const saved = await prisma.uploadSession.updateMany({
      where: { id: current.id, userId: current.userId, status: current.status, s3UpdatedAt: current.s3UpdatedAt },
      data: { cancelRequestedAt: new Date() },
    })
    if (saved.count) return { status: 'pending', retryAfter: retryAfter(current) }
    current = await prisma.uploadSession.findFirst({ where: { id: current.id, userId: current.userId } })
  }
  // A highly contended row is not evidence that cancellation was recorded.
  throw new Error('Could not persist the cancellation request.')
}

// Safe to call from both HTTP DELETE and the recovery worker. Once a provider
// result is ambiguous, persist the request and report pending, never canceled.
export async function requestUploadCancellation(session: UploadSession): Promise<CancelResult> {
  if (session.status === 'completed') return { status: 'completed' }
  try {
    if (session.s3PartSize != null) return { status: await abortS3Multipart(session) }
    if (session.googleSessionUri) return { status: await cancelGoogleUpload(session) }
    const result = await recoverS3Session(session, true)
    if (result !== 'uploading') return { status: result }
  } catch {
    // The provider may still be processing the operation, or be temporarily
    // unreachable. Retain recovery information and retry in the sweep.
  }
  const current = await prisma.uploadSession.findFirst({ where: { id: session.id, userId: session.userId } })
  return persistPending(current)
}
