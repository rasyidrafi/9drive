import { assertUploadVerified } from '../uploads/integrity.js'
import type { Response } from 'express'
import { google } from '../google/google-sdk.js'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { hashToken, randomToken } from '../../utils/crypto.js'
import { HTTP } from '../../utils/http-status.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { assertOriginalPreviewAllowed } from '../verification/restrictions.js'
import { fileDto } from './file-dto.js'

const SHARE_TOKEN_BYTES = 32

export async function listSharedLinks(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const shares = await prisma.fileShare.findMany({
    where: {
      userId,
      enabled: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    include: {
      file: {
        include: {
          connectedAccount: { select: { email: true, provider: true } },
          folder: { select: { id: true, name: true } },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  })
  return res.json({
    shares: shares
      .filter((share) => share.file.status === 'active')
      .map((share) => ({
        id: share.id,
        url:
          typeof share.token === 'string' && share.token !== ''
            ? `${env.FRONTEND_URL}/public/files/${share.token}`
            : null,
        createdAt: share.createdAt.toISOString(),
        expiresAt: share.expiresAt?.toISOString() ?? null,
        file: fileDto(share.file),
      })),
  })
}

export async function createShareLink(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const file = await prisma.file.findFirstOrThrow({
    where: { id: String(req.params.id), userId, status: 'active' },
  })
  assertUploadVerified(file)
  const existingShare = await prisma.fileShare.findFirst({
    where: {
      fileId: file.id,
      userId,
      enabled: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: { createdAt: 'desc' },
  })
  let shareId = existingShare?.id
  let token = existingShare?.token
  if (!existingShare) {
    token = randomToken(SHARE_TOKEN_BYTES)
    const share = await prisma.fileShare.create({
      data: { fileId: file.id, userId, token, tokenHash: hashToken(token) },
    })
    shareId = share.id
  }
  return res.status(existingShare ? HTTP.OK : HTTP.CREATED).json({
    url: `${env.FRONTEND_URL}/public/files/${token}`,
    shareId,
  })
}

export async function revokeShareLink(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  await prisma.fileShare.updateMany({
    where: { fileId: String(req.params.id), userId, enabled: true },
    data: { enabled: false },
  })
  return res.json({ status: 'ok' })
}

function googleErrorMessage(error: unknown) {
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message
  }
  return ''
}

export async function makeFilePublic(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const file = await prisma.file.findFirstOrThrow({
    where: { id: String(req.params.id), userId },
    include: { connectedAccount: true },
  })
  if (file.provider !== 'google_drive') {
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'UNSUPPORTED_PROVIDER',
      message: 'Only Google Drive files can be made public.',
    })
  }
  await assertOriginalPreviewAllowed(file)
  try {
    const auth = await getAuthedGoogleClient(file.connectedAccount)
    const drive = google.drive({ version: 'v3', auth })
    // WHY: Explicit, user-initiated sharing: anyone with the link can view, not edit.
    await drive.permissions.create({
      fileId: file.providerFileId,
      requestBody: { role: 'reader', type: 'anyone' },
    })
    const metadata = await drive.files.get({
      fileId: file.providerFileId,
      fields: 'webViewLink,webContentLink',
    })
    return res.json({
      status: 'ok',
      url: metadata.data.webViewLink ?? metadata.data.webContentLink,
    })
  } catch (error) {
    const message = googleErrorMessage(error)
    return res.status(HTTP.INTERNAL_SERVER_ERROR).json({
      code: 'GOOGLE_API_ERROR',
      message: message.length > 0 ? message : 'Failed to update Google Drive permissions.',
    })
  }
}

export async function getViewUrl(req: AuthRequest, res: Response) {
  const file = await prisma.file.findFirstOrThrow({
    where: { id: String(req.params.id), userId: authenticatedUser(req).id },
    include: { connectedAccount: true },
  })
  if (file.provider === 's3') return res.json({ url: null })
  await assertOriginalPreviewAllowed(file)
  const auth = await getAuthedGoogleClient(file.connectedAccount)
  const drive = google.drive({ version: 'v3', auth })
  const metadata = await drive.files.get({
    fileId: file.providerFileId,
    fields: 'webViewLink,webContentLink',
  })
  return res.json({ url: metadata.data.webViewLink ?? metadata.data.webContentLink })
}
