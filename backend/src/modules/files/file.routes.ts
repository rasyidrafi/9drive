import { Router } from 'express'
import { authenticatedUser, requireAuth } from '../../middleware/auth.middleware.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { deliverRecovery } from '../recovery/delivery.js'
import { getFileAvailability } from './file-route-availability.js'
import { moveBatchFiles, trashBatchFiles, verifiedUploads } from './file-route-batch.js'
import { downloadBatchFiles } from './file-route-batch-download.js'
import { getFile, syncGoogleFiles, updateFile } from './file-route-detail.js'
import { listFiles } from './file-route-listing.js'
import { deleteBatchFilesPermanently } from './file-route-permanent-delete.js'
import {
  createPreviewToken,
  deliverFileMedium,
  deliverPreviewAsset,
  downloadFile,
  createOriginalAttachment,
  redirectOriginalAttachment,
  redirectPreview,
} from './file-route-preview.js'
import {
  createShareLink,
  getViewUrl,
  listSharedLinks,
  makeFilePublic,
  revokeShareLink,
} from './file-route-sharing.js'
import { authorizeThumbnails, resolveRequestedGallery, thumbnailBatchSchema, thumbnailBytesSchema } from '../media/thumbnail-batch.js'
import { readBatch, sendBinary } from '../thumbnail-replicas/service.js'
import { getFileThumbnail } from './file-route-thumbnail.js'
import { listTrash, restoreBatchFiles, trashFile } from './file-route-trash.js'
import { thumbnailSettingsRouter } from './thumbnail-settings.routes.js'

export const fileRouter = Router()

// WHY: Authentication failures must not become cacheable thumbnail responses.
const cacheGuard = privateResponse({ vary: ['Authorization'] })

fileRouter.get('/original-attachment/:token', redirectOriginalAttachment)
fileRouter.get('/preview/:token', redirectPreview)
fileRouter.get('/preview/:token/recovery/:artifactKey', deliverRecovery)
fileRouter.get('/preview/:token/*asset', deliverPreviewAsset)
fileRouter.use('/:id/thumbnail', cacheGuard)
fileRouter.use('/batch/thumbnails', cacheGuard)
fileRouter.use('/batch/thumbnail-bytes', cacheGuard)
fileRouter.use('/:id/availability', cacheGuard)

fileRouter.use(requireAuth)
fileRouter.use(thumbnailSettingsRouter)

fileRouter.get('/:id/medium', deliverFileMedium)
fileRouter.get('/', listFiles)
fileRouter.patch('/batch', moveBatchFiles)
fileRouter.delete('/batch', trashBatchFiles)
fileRouter.get('/trash', listTrash)
fileRouter.post('/batch/verification', verifiedUploads)
fileRouter.post('/batch/thumbnails', async (req, res) => {
  const { items } = thumbnailBatchSchema.parse(req.body)
  const results = await authorizeThumbnails(authenticatedUser(req), items)
  if (!res.destroyed) res.set('Referrer-Policy', 'no-referrer').json({ items: results })
})
fileRouter.post('/batch/thumbnail-bytes', async (req, res) => {
  const { items } = thumbnailBytesSchema.parse(req.body)
  const user = authenticatedUser(req)
  const scope = { userId: user.id, sessionId: user.sessionId }
  const recheck = () => resolveRequestedGallery(scope, items)
  const bodies = await readBatch(await recheck(), recheck)
  if (!res.destroyed) sendBinary(res, bodies)
})
fileRouter.post('/batch/restore', restoreBatchFiles)
fileRouter.delete('/batch/permanent', deleteBatchFilesPermanently)
fileRouter.get('/shared-links', listSharedLinks)
fileRouter.post('/sync-google', syncGoogleFiles)
fileRouter.get('/:id', getFile)
fileRouter.get('/:id/availability', getFileAvailability)
fileRouter.patch('/:id', updateFile)
fileRouter.post('/:id/share', createShareLink)
fileRouter.post('/:id/public-permission', requireAuth, makeFilePublic)
fileRouter.delete('/:id/share', revokeShareLink)
fileRouter.post('/:id/preview-token', createPreviewToken)
fileRouter.get('/:id/view-url', getViewUrl)
fileRouter.get('/:id/thumbnail', getFileThumbnail)
fileRouter.post('/:id/original-attachment-token', createOriginalAttachment)
fileRouter.get('/:id/download', downloadFile)
fileRouter.delete('/:id', trashFile)
fileRouter.post('/batch-download', downloadBatchFiles)
