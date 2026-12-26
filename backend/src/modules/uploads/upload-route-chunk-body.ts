import type { UploadSession } from '@prisma/client'
import type { Response } from 'express'
import type { AuthRequest } from '../../middleware/auth.middleware.js'
import type { ContentRange } from './upload-request.js'

export type UploadChunk = {
  req: AuthRequest
  res: Response
  session: UploadSession
  range: ContentRange
}

// WHY: Stop incomplete bodies, but let storage settle after all bytes arrive even if the client disconnects.
export function requestDisconnectSignal(req: AuthRequest, res: Response) {
  const controller = new AbortController()
  const aborted = () => {
    if (!req.complete) controller.abort()
  }
  const requestClosed = () => {
    if (!req.complete) aborted()
  }
  const responseClosed = () => {
    if (!res.writableEnded && !req.complete) aborted()
  }
  req.once('aborted', aborted)
  req.once('close', requestClosed)
  res.once('close', responseClosed)
  if ((req.destroyed || res.destroyed) && !req.complete) aborted()
  return {
    signal: controller.signal,
    cleanup: () => {
      req.off('aborted', aborted)
      req.off('close', requestClosed)
      res.off('close', responseClosed)
    },
  }
}
