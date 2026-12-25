import { Router } from 'express'
import { prisma } from '../../config/prisma.js'
import { hashToken } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { streamProviderFile } from '../files/stream-file.js'
import { deliverMedia } from '../renditions/delivery.js'
import { getThumbnail } from '../media/delivery.js'

export const publicRouter = Router()

async function findSharedFile(token: string) {
  const share = await prisma.fileShare.findFirst({
    where: {
      tokenHash: hashToken(token), enabled: true, user: { status: 'active' },
      file: { connectedAccount: { status: 'connected' } },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    include: { file: { include: { connectedAccount: true } } },
  })
  if (!share || share.file.status !== 'active' || share.file.deletedAt) throw new HttpError(404, 'SHARED_FILE_NOT_FOUND', 'Shared file not found.')
  return share.file
}

publicRouter.get('/files/:token', async (req, res, next) => {
  try {
    const file = await findSharedFile(String(req.params.token))
    return res.json({ file: { id: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes.toString(), createdAt: file.createdAt } })
  } catch (error) {
    return next(error)
  }
})

publicRouter.get('/files/:token/download', async (req, res, next) => {
  try {
    const file = await findSharedFile(String(req.params.token))
    return streamProviderFile(file, req.headers.range, res, { disposition: 'attachment' })
  } catch (error) {
    return next(error)
  }
})

publicRouter.use('/files/:token/preview', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  next()
})

publicRouter.get('/files/:token/preview/*asset', async (req, res) => {
  const file = await findSharedFile(req.params.token)
  if (req.params.asset.length === 1 && req.params.asset[0] === 'thumbnail') {
    const thumbnail = await getThumbnail(file)
    if (!thumbnail) return res.status(202).set('Retry-After', '2').end()
    // Even no-store responses can be converted to 304 by Express send().
    // Shared thumbnails must always reflect the current authorized version.
    return res.type('image/webp').set('Content-Length', String(thumbnail.length)).end(thumbnail)
  }
  return deliverMedia(file, req.params.asset, res, 'thumbnail')
})

publicRouter.get('/files/:token/preview', async (req, res, next) => {
  try {
    const file = await findSharedFile(String(req.params.token))
    return streamProviderFile(file, req.headers.range, res, { disposition: 'inline' })
  } catch (error) {
    return next(error)
  }
})
