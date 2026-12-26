import type { Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { isContentRangeFailure, parseContentRange } from './upload-request.js'
import { sendCancelPending } from './upload-route-cancel.js'
import { receiveGoogleChunk } from './upload-route-chunk-google.js'
import { receiveS3Chunk } from './upload-route-chunk-s3.js'

export async function putResumableUploadChunk(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const session = await prisma.uploadSession.findFirstOrThrow({
    where: { id: String(req.params.id), userId },
  })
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
    where: { id: session.targetConnectedAccountId, userId, status: 'connected' },
  })
  const chunk = { req, res, session, range }
  if (account.provider === 's3') return await receiveS3Chunk(chunk, account.id)
  return await receiveGoogleChunk(chunk, account)
}
