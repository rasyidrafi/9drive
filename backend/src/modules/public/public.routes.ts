import { HTTP } from '../../utils/http-status.js'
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
  if (share?.file.status !== 'active' || share.file.deletedAt) throw new HttpError(HTTP.NOT_FOUND, 'SHARED_FILE_NOT_FOUND', 'Shared file not found.')
  return share.file
}

publicRouter.get('/files/:token', async (req, res) => {
  const file = await findSharedFile(String(req.params.token))
  return res.json({ file: { id: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes.toString(), createdAt: file.createdAt } })
})

publicRouter.get('/files/:token/download', async (req, res) => {
  const file = await findSharedFile(String(req.params.token))
  return await streamProviderFile(file, { range: req.headers.range, res, disposition: 'attachment' })
})

publicRouter.get('/files/:token/preview/*asset', async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  const file = await findSharedFile(req.params.token)
  if (req.params.asset.length === 1 && req.params.asset[0] === 'thumbnail') {
    const thumbnail = await getThumbnail(file)
    if (!thumbnail) return res.status(HTTP.ACCEPTED).set('Retry-After', '2').end()
    // WHY: Even no-store responses can be converted to 304 by Express send(); shared thumbnails must reflect the current version.
    return res.type('image/webp').set('Content-Length', String(thumbnail.length)).end(thumbnail)
  }
  return await deliverMedia(file, { parts: req.params.asset, res, thumbnail: 'thumbnail' })
})

publicRouter.get('/files/:token/preview', async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  const file = await findSharedFile(String(req.params.token))
  return await streamProviderFile(file, { range: req.headers.range, res, disposition: 'inline' })
})
