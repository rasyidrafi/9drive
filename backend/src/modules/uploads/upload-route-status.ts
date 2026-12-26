import type { UploadSession } from '@prisma/client'
import type { Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import {
  finishGoogleUpload,
  googleDeadline,
  googleLease,
  googleQuery,
  googleToken,
  releaseGoogleSession,
} from './google-session.js'
import { getS3MultipartProgress } from './s3-multipart.js'
import { recoverS3Session } from './s3-session.js'
import {
  isFailedProviderUploadStatus,
  parseAcknowledgedOffset,
  RESUME_INCOMPLETE_STATUS,
} from './upload-request.js'
import { sendCancelPending } from './upload-route-cancel.js'

async function googleUploadProgress(session: UploadSession) {
  const locked = await googleLease(session)
  if (locked === 'completed') return { status: 'completed', offset: String(session.sizeBytes) }
  if (locked === 'canceled') return { status: 'failed', offset: '0' }
  let finished = false
  try {
    const { account, authorization } = await googleToken(locked)
    const response = await googleQuery(locked, { authorization, signal: googleDeadline(locked) })
    if (response.status === RESUME_INCOMPLETE_STATUS) {
      return { status: 'uploading', offset: parseAcknowledgedOffset(response.headers.get('range')) }
    }
    if (response.ok) {
      await finishGoogleUpload(locked, { accountId: account.id, response })
      finished = true
      return { status: 'completed', offset: String(session.sizeBytes) }
    }
    if (isFailedProviderUploadStatus(response.status)) return { status: 'failed', offset: '0' }
    throw new HttpError(
      HTTP.BAD_GATEWAY,
      'UPLOAD_STATUS_FAILED',
      'Could not query the storage provider.',
    )
  } finally {
    if (!finished) await releaseGoogleSession(locked).catch(() => undefined)
  }
}

async function s3UploadProgress(session: UploadSession) {
  if (session.s3PartSize != null) return await getS3MultipartProgress(session)
  if (session.status !== 's3_sending') return { status: 'uploading', offset: '0' }
  const status = await recoverS3Session(session, false)
  return { status, offset: status === 'completed' ? String(session.sizeBytes) : '0' }
}

export async function getResumableUploadStatus(req: AuthRequest, res: Response) {
  const session = await prisma.uploadSession.findFirstOrThrow({
    where: { id: String(req.params.id), userId: authenticatedUser(req).id },
  })
  if (session.status === 'completed')
    return res.json({ status: 'completed', offset: String(session.sizeBytes) })
  if (session.cancelRequestedAt) return sendCancelPending(res)
  if (
    session.s3PartSize != null ||
    session.googleSessionUri == null ||
    session.googleSessionUri === ''
  )
    return res.json(await s3UploadProgress(session))
  return res.json(await googleUploadProgress(session))
}
