import type { Request, Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { assertThumbnailVersion } from '../media/delivery.js'
import { deliverMedia, deliverMedium } from '../renditions/delivery.js'
import { directPlaybackUrl } from '../renditions/direct.js'
import { issuePreview, resolvePreview } from '../renditions/session.js'
import { streamProviderFile } from './stream-file.js'

export async function streamPreview(req: Request, res: Response) {
  res.set('Cache-Control', 'private, no-store')
  const file = await resolvePreview(String(req.params.token))
  return await streamProviderFile(file, { range: req.headers.range, res, disposition: 'inline' })
}

export async function deliverPreviewAsset(req: Request, res: Response) {
  res.set('Cache-Control', 'private, no-store')
  const file = await resolvePreview(String(req.params.token))
  const asset = Array.isArray(req.params.asset) ? req.params.asset : [req.params.asset]
  return await deliverMedia(file, { parts: asset, res })
}

export async function deliverFileMedium(req: AuthRequest, res: Response) {
  res.set('Cache-Control', 'private, no-store').vary('Authorization')
  const file = await prisma.file.findFirst({
    where: {
      id: String(req.params.id),
      userId: authenticatedUser(req).id,
      status: 'active',
      deletedAt: null,
      mimeType: { startsWith: 'image/' },
      connectedAccount: { status: 'connected' },
    },
  })
  if (!file) return res.status(HTTP.NOT_FOUND).end()
  if (req.query.v !== undefined) {
    if (typeof req.query.v !== 'string') return res.status(HTTP.BAD_REQUEST).end()
    assertThumbnailVersion(file, req.query.v)
  }
  return await deliverMedium(file, res)
}

export async function createPreviewToken(req: AuthRequest, res: Response) {
  const user = authenticatedUser(req)
  const file = await prisma.file.findFirstOrThrow({
    where: {
      id: String(req.params.id),
      userId: user.id,
      status: 'active',
      deletedAt: null,
      connectedAccount: { status: 'connected' },
    },
  })
  const video = file.mimeType.startsWith('video/')
  const driveUrl =
    video && file.provider === 'google_drive'
      ? `https://drive.google.com/file/d/${encodeURIComponent(file.providerFileId)}/preview`
      : undefined
  const directUrl = video && file.provider === 's3' ? await directPlaybackUrl(file) : undefined
  return res
    .status(HTTP.CREATED)
    .set('Cache-Control', 'no-store')
    .json({
      ...issuePreview(file, user.sessionId),
      animationDelaysMs: file.animationDelaysMs ?? undefined,
      driveUrl,
      directUrl,
    })
}

export async function downloadFile(req: AuthRequest, res: Response) {
  const file = await prisma.file.findFirstOrThrow({
    where: { id: String(req.params.id), userId: authenticatedUser(req).id },
    include: { connectedAccount: true },
  })
  return await streamProviderFile(file, {
    range: req.headers.range,
    res,
    disposition: 'attachment',
  })
}
