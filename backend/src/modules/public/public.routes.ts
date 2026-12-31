import { HTTP } from '../../utils/http-status.js'
import { Router } from 'express'
import { prisma } from '../../config/prisma.js'
import { hashToken } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { redirectToStorage } from '../files/signed-file.js'
import { getThumbnail } from '../media/delivery.js'
import { assertInlinePlaybackReady, deliverMedia } from '../renditions/delivery.js'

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
  if (share?.file.status !== 'active' || share.file.pendingSha256 != null || share.file.deletedAt) throw new HttpError(HTTP.NOT_FOUND, 'SHARED_FILE_NOT_FOUND', 'Shared file not found.')
  return share.file
}

publicRouter.get('/files/:token', async (req, res) => {
  const file = await findSharedFile(String(req.params.token))
  return res.json({ file: { id: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes.toString(), createdAt: file.createdAt } })
})

publicRouter.get('/files/:token/download', async (req, res) => {
  const file = await findSharedFile(String(req.params.token))
  return await redirectToStorage(file, { res, disposition: 'attachment' })
})

publicRouter.get('/files/:token/preview/*asset', async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  const file = await findSharedFile(req.params.token)
  if (req.params.asset.length === 1 && req.params.asset[0] === 'thumbnail') {
    const thumbnail = await getThumbnail(file)
    if (thumbnail === null || thumbnail === '') return res.status(HTTP.ACCEPTED).set('Retry-After', '2').end()
    return res.set('Referrer-Policy', 'no-referrer').status(HTTP.FOUND).set('Location', thumbnail).end()
  }
  return await deliverMedia(file, { parts: req.params.asset, res })
})

publicRouter.get('/files/:token/preview', async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  const file = await findSharedFile(String(req.params.token))
  await assertInlinePlaybackReady(file)
  return await redirectToStorage(file, { res, disposition: 'inline' })
})
