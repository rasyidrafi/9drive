import { assertUploadIntegrity } from './integrity.js'
import { Router, type Response } from 'express'
import { prisma } from '../../config/prisma.js'
import {
  authenticatedUser,
  requireAuth,
  type AuthRequest,
} from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { getS3MultipartProgress } from './s3-multipart.js'
import { requestUploadCancellation } from './upload-cancellation.js'
import { checkUploadDuplicates } from './upload-duplicates.js'
import { DEFAULT_CANCEL_RETRY_AFTER_SECONDS } from './upload-request.js'
import { initializeUpload } from './upload-route-init.js'
import { acknowledgeUploadPart, signUploadPart } from './upload-route-direct.js'
import { UPLOAD_CANCEL_PENDING } from './upload-state.js'

export const uploadRouter = Router()

function sessionOwner(req: AuthRequest) {
  return { id: String(req.params.id), userId: authenticatedUser(req).id }
}

function sendCancelPending(res: Response, retryAfter = DEFAULT_CANCEL_RETRY_AFTER_SECONDS) {
  return res.set('Retry-After', String(retryAfter)).status(HTTP.CONFLICT).json({
    code: UPLOAD_CANCEL_PENDING,
    message: 'Cancellation is pending provider confirmation.',
  })
}

export async function cancelResumableUpload(req: AuthRequest, res: Response) {
  const session = await prisma.uploadSession.findFirst({ where: sessionOwner(req) })
  if (!session) return res.json({ status: 'canceled' })
  const result = await requestUploadCancellation(session)
  if (result.status === 'pending') return sendCancelPending(res, result.retryAfter)
  return res.json(result)
}

export async function getResumableUploadStatus(req: AuthRequest, res: Response) {
  const session = await prisma.uploadSession.findFirstOrThrow({ where: sessionOwner(req) })
  assertUploadIntegrity(session)
  if (session.s3PartSize == null)
    throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_PROVIDER_UNSUPPORTED', 'Legacy upload sessions are not supported.')
  if (session.status === 'completed')
    return res.json({ status: 'completed', offset: String(session.sizeBytes) })
  if (session.cancelRequestedAt) return sendCancelPending(res)
  return res.json(await getS3MultipartProgress(session))
}

uploadRouter.post('/duplicates', requireAuth, checkUploadDuplicates)
uploadRouter.post('/resumable/init', requireAuth, initializeUpload)
uploadRouter.post('/resumable/part/:id', requireAuth, signUploadPart)
uploadRouter.post('/resumable/ack/:id', requireAuth, acknowledgeUploadPart)
uploadRouter.get('/resumable/status/:id', requireAuth, getResumableUploadStatus)
uploadRouter.delete('/resumable/:id', requireAuth, cancelResumableUpload)
