import type { Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { requestUploadCancellation } from './upload-cancellation.js'
import { DEFAULT_CANCEL_RETRY_AFTER_SECONDS } from './upload-request.js'
import { UPLOAD_CANCEL_PENDING } from './upload-state.js'

export function sendCancelPending(res: Response, retryAfter = DEFAULT_CANCEL_RETRY_AFTER_SECONDS) {
  return res.set('Retry-After', String(retryAfter)).status(HTTP.CONFLICT).json({
    code: UPLOAD_CANCEL_PENDING,
    message: 'Cancellation is pending provider confirmation.',
  })
}

export async function cancelResumableUpload(req: AuthRequest, res: Response) {
  const session = await prisma.uploadSession.findFirst({
    where: { id: String(req.params.id), userId: authenticatedUser(req).id },
  })
  if (!session) return res.json({ status: 'canceled' })
  const result = await requestUploadCancellation(session)
  if (result.status === 'pending') return sendCancelPending(res, result.retryAfter)
  return res.json(result)
}
