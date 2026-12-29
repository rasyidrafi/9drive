import type { Prisma } from '@prisma/client'
import type { Response } from 'express'
import { google } from '../google/google-sdk.js'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { createAuditLog } from '../../utils/audit.js'
import { getAuthedGoogleClient, syncGoogleAppFolderFiles } from '../google/google.service.js'
import { fileDto } from './file-dto.js'
import { ownerPresentations } from './file-route-presentation.js'

const MAX_FILE_NAME_LENGTH = 255

const FILE_VIEW_INCLUDE = {
  connectedAccount: { select: { id: true, email: true, provider: true } },
  folder: { select: { id: true, name: true } },
} satisfies Prisma.FileInclude

const updateFileSchema = z.object({
  name: z.string().min(1).max(MAX_FILE_NAME_LENGTH).optional(),
  folderId: z.string().nullable().optional(),
})

const syncGoogleSchema = z.object({
  connectedAccountId: z.string().min(1).optional(),
})

export async function getFile(req: AuthRequest, res: Response) {
  res.set('Cache-Control', 'private, no-store')
  const file = await prisma.file.findFirstOrThrow({
    where: { id: String(req.params.id), userId: authenticatedUser(req).id },
    include: FILE_VIEW_INCLUDE,
  })
  const presentation = (await ownerPresentations(authenticatedUser(req).id, [file])).get(file.id)
  return res.json({ file: { ...fileDto(file), ...(presentation ? { presentation } : {}) } })
}

export async function updateFile(req: AuthRequest, res: Response) {
  const body = updateFileSchema.parse(req.body)
  const userId = authenticatedUser(req).id
  const file = await prisma.file.findFirstOrThrow({
    where: { id: String(req.params.id), userId },
    include: { connectedAccount: true },
  })
  const drive =
    file.provider === 's3'
      ? null
      : google.drive({
          version: 'v3',
          auth: await getAuthedGoogleClient(file.connectedAccount),
        })
  if (typeof body.folderId === 'string' && body.folderId !== '') {
    await prisma.folder.findFirstOrThrow({
      where: { id: body.folderId, userId, deletedAt: null },
    })
  }
  if (body.name !== undefined && drive !== null) {
    await drive.files.update({
      fileId: file.providerFileId,
      requestBody: { name: body.name },
    })
  }
  const updated = await prisma.file.update({
    where: { id: file.id },
    data: {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.folderId !== undefined ? { folderId: body.folderId, localPlacement: true } : {}),
    },
    include: FILE_VIEW_INCLUDE,
  })
  await createAuditLog(userId, {
    action: 'UPDATE_FILE',
    entityType: 'file',
    entityId: updated.id,
    metadata: {
      name: updated.name,
      updates: body,
    },
  })
  return res.json({ file: fileDto(updated) })
}

export async function syncGoogleFiles(req: AuthRequest, res: Response) {
  const body = syncGoogleSchema.parse(req.body ?? {})
  const userId = authenticatedUser(req).id
  const accounts = await prisma.connectedAccount.findMany({
    where: {
      userId,
      provider: 'google_drive',
      status: 'connected',
      ...(body.connectedAccountId !== undefined ? { id: body.connectedAccountId } : {}),
    },
    select: { id: true },
  })
  const results: Awaited<ReturnType<typeof syncGoogleAppFolderFiles>>[] = []
  for (const account of accounts) {
    results.push(await syncGoogleAppFolderFiles(account.id, userId))
  }
  return res.json({ status: 'ok', results })
}
