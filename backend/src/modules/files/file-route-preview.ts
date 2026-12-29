import { requiresRecoveryPresentation } from '../recovery/restrictions.js'
import type { Request, Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { assertThumbnailVersion } from '../media/delivery.js'
import { recoveryStatus } from '../recovery/status.js'
import { lookupRecoveryPresentation } from '../recovery/delivery.js'
import { deliverMedia, deliverMedium } from '../renditions/delivery.js'
import { directPlaybackUrl } from '../renditions/direct.js'
import { issueOriginalAttachment, issuePreview, resolveOriginalAttachment, resolvePreview } from '../renditions/session.js'
import { streamProviderFile } from './stream-file.js'

const cacheControl = 'Cache-Control'
const privateNoStore = 'private, no-store'

export async function streamPreview(req: Request, res: Response) {
  res.set(cacheControl, privateNoStore)
  const file = await resolvePreview(String(req.params.token))
  return await streamProviderFile(file, { range: req.headers.range, res, disposition: 'inline' })
}

export async function deliverPreviewAsset(req: Request, res: Response) {
  res.set(cacheControl, privateNoStore)
  const file = await resolvePreview(String(req.params.token))
  const asset = Array.isArray(req.params.asset) ? req.params.asset : [req.params.asset]
  return await deliverMedia(file, { parts: asset, res })
}

export async function deliverFileMedium(req: AuthRequest, res: Response) {
  res.set(cacheControl, privateNoStore).vary('Authorization')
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

async function previewRecovery(file: Parameters<typeof lookupRecoveryPresentation>[0], enabled: boolean) {
  if (!enabled) return { restricted: await requiresRecoveryPresentation(file) }
  const presentation = await lookupRecoveryPresentation(file)
  if (presentation !== undefined) return { presentation, restricted: true }
  return { recoveryState: await recoveryStatus(file), restricted: await requiresRecoveryPresentation(file) }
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
  const { presentation, recoveryState, restricted } = await previewRecovery(file, req.query.recovery === '1')
  const preview = issuePreview(file, user.sessionId)
  const video = file.mimeType.startsWith('video/')
  const driveUrl =
    !restricted && video && file.provider === 'google_drive'
      ? `https://drive.google.com/file/d/${encodeURIComponent(file.providerFileId)}/preview`
      : undefined
  const directUrl = !restricted && video && file.provider === 's3' ? await directPlaybackUrl(file) : undefined
  return res
    .status(HTTP.CREATED)
    .set(cacheControl, 'no-store')
    .json({
      ...preview,
      ...(presentation
        ? {
            recovery: {
              path: `${preview.path}/recovery/${presentation.artifactKey}`,
              mimeType: presentation.outputMime,
              outcome: presentation.outcome,
              coverage: presentation.coverage,
              version: presentation.artifactKey,
            },
          }
        : {}),
      recoveryState,
      animationDelaysMs: restricted ? undefined : file.animationDelaysMs ?? undefined,
      driveUrl,
      directUrl,
    })
}

export async function createOriginalAttachment(req: AuthRequest, res: Response) {
  const user = authenticatedUser(req)
  const file = await prisma.file.findFirstOrThrow({ where: { id: String(req.params.id), userId: user.id,
    status: 'active', deletedAt: null, connectedAccount: { status: 'connected' } } })
  return res.status(HTTP.CREATED).set(cacheControl, 'no-store').json(issueOriginalAttachment(file, user.sessionId))
}

export async function streamOriginalAttachment(req: Request, res: Response) {
  const file = await resolveOriginalAttachment(String(req.params.token))
  res.set(cacheControl, privateNoStore).set('Referrer-Policy', 'no-referrer')
  return await streamProviderFile(file, { range: req.headers.range, res, disposition: 'attachment' })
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
