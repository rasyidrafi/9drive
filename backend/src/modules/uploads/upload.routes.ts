import type { UploadSession } from '@prisma/client'
import { Router, type NextFunction, type Response } from 'express'
import { prisma } from '../../config/prisma.js'
import {
  authenticatedUser,
  requireAuth,
  type AuthRequest,
} from '../../middleware/auth.middleware.js'
import { requestCallback } from '../../middleware/express-callback.js'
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
import { requestUploadCancellation } from './upload-cancellation.js'
import { checkUploadDuplicates } from './upload-duplicates.js'
import {
  DEFAULT_CANCEL_RETRY_AFTER_SECONDS,
  isContentRangeFailure,
  isFailedProviderUploadStatus,
  parseAcknowledgedOffset,
  parseContentRange,
  RESUME_INCOMPLETE_STATUS,
} from './upload-request.js'
import { receiveGoogleChunk } from './upload-route-chunk-google.js'
import { receiveS3Chunk } from './upload-route-chunk-s3.js'
import { processFormUpload } from './upload-route-form.js'
import { initializeUpload } from './upload-route-init.js'
import { UPLOAD_CANCEL_PENDING } from './upload-state.js'

export const uploadRouter = Router()

export const handleUpload = requestCallback(
  async ([req, res, next]: [AuthRequest, Response, NextFunction]) => {
    try {
      await processFormUpload({ req, res, next })
    } catch (error) {
      return next(error)
    }
  },
)

function sessionOwner(req: AuthRequest) {
  return { id: String(req.params.id), userId: authenticatedUser(req).id }
}

function sendCancelPending(res: Response, retryAfter = DEFAULT_CANCEL_RETRY_AFTER_SECONDS) {
  return res.set('Retry-After', String(retryAfter)).status(HTTP.CONFLICT).json({
    code: UPLOAD_CANCEL_PENDING,
    message: 'Cancellation is pending provider confirmation.',
  })
}

async function cancelResumableUpload(req: AuthRequest, res: Response) {
  const session = await prisma.uploadSession.findFirst({ where: sessionOwner(req) })
  if (!session) return res.json({ status: 'canceled' })
  const result = await requestUploadCancellation(session)
  if (result.status === 'pending') return sendCancelPending(res, result.retryAfter)
  return res.json(result)
}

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

async function getResumableUploadStatus(req: AuthRequest, res: Response) {
  const session = await prisma.uploadSession.findFirstOrThrow({ where: sessionOwner(req) })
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

async function putResumableUploadChunk(req: AuthRequest, res: Response) {
  const where = sessionOwner(req)
  const session = await prisma.uploadSession.findFirstOrThrow({ where })
  const range = parseContentRange(req.headers['content-range'], session.sizeBytes)
  if (isContentRangeFailure(range)) return res.status(HTTP.BAD_REQUEST).json(range)
  if (session.status === 'completed') {
    req.resume()
    return res.json({ status: 'completed', offset: String(range.totalBytes) })
  }
  if (session.cancelRequestedAt) {
    req.resume()
    return sendCancelPending(res)
  }
  if (session.targetConnectedAccountId == null || session.targetConnectedAccountId === '')
    return res
      .status(HTTP.CONFLICT)
      .json({ code: 'ACCOUNT_DISCONNECTED', message: 'Storage was disconnected.' })
  const account = await prisma.connectedAccount.findFirstOrThrow({
    where: { id: session.targetConnectedAccountId, userId: where.userId, status: 'connected' },
  })
  const chunk = { req, res, session, range }
  if (account.provider === 's3') return await receiveS3Chunk(chunk, account.id)
  return await receiveGoogleChunk(chunk, account)
}

uploadRouter.post('/', requireAuth, handleUpload)
uploadRouter.post('/duplicates', requireAuth, checkUploadDuplicates)
uploadRouter.post('/resumable/init', requireAuth, initializeUpload)
uploadRouter.get('/resumable/status/:id', requireAuth, getResumableUploadStatus)
uploadRouter.put('/resumable/chunk/:id', requireAuth, putResumableUploadChunk)
uploadRouter.delete('/resumable/:id', requireAuth, cancelResumableUpload)
