import { Router } from 'express'
import { requireApiKey } from '../../middleware/api-key.middleware.js'
import { initializeUpload } from '../uploads/upload-route-init.js'
import { acknowledgeUploadPart, signUploadPart } from '../uploads/upload-route-direct.js'
import { cancelResumableUpload, getResumableUploadStatus } from '../uploads/upload.routes.js'

export const publicApiRouter = Router()
const authorizeUpload = requireApiKey('files:upload')

publicApiRouter.post('/v1/uploads/resumable/init', authorizeUpload, initializeUpload)
publicApiRouter.post('/v1/uploads/resumable/part/:id', authorizeUpload, signUploadPart)
publicApiRouter.post('/v1/uploads/resumable/ack/:id', authorizeUpload, acknowledgeUploadPart)
publicApiRouter.get('/v1/uploads/resumable/status/:id', authorizeUpload, getResumableUploadStatus)
publicApiRouter.delete('/v1/uploads/resumable/:id', authorizeUpload, cancelResumableUpload)
