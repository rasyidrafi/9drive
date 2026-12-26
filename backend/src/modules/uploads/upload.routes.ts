import { Router } from 'express'
import { requestCallback } from '../../middleware/express-callback.js'
import type { NextFunction, Response } from 'express'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { cancelResumableUpload } from './upload-route-cancel.js'
import { putResumableUploadChunk } from './upload-route-chunk.js'
import { processFormUpload } from './upload-route-form.js'
import { initializeUpload } from './upload-route-init.js'
import { getResumableUploadStatus } from './upload-route-status.js'

export const uploadRouter = Router()

export const handleUpload = requestCallback(async ([req, res, next]: [AuthRequest, Response, NextFunction]) => {
  try {
    await processFormUpload({ req, res, next })
  } catch (error) {
    return next(error)
  }
})

uploadRouter.post('/', requireAuth, handleUpload)
uploadRouter.post('/resumable/init', requireAuth, initializeUpload)
uploadRouter.get('/resumable/status/:id', requireAuth, getResumableUploadStatus)
uploadRouter.put('/resumable/chunk/:id', requireAuth, putResumableUploadChunk)
uploadRouter.delete('/resumable/:id', requireAuth, cancelResumableUpload)
