import { thumbnailSourceSelect, thumbnailVersion } from '../media/version.js'
import { integrityFailed, ownerFileStatus, uploadDigestMismatch } from '../uploads/integrity.js'
import type { Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { createAuditLog } from '../../utils/audit.js'

export const MAX_BATCH_FILE_IDS = 100

export const batchFileSchema = z.object({
  fileIds: z.array(z.string().min(1)).min(1).max(MAX_BATCH_FILE_IDS),
})

export async function verifiedUploads(req: AuthRequest, res: Response) {
  const { fileIds } = batchFileSchema.parse(req.body)
  const userId = authenticatedUser(req).id
  const files = await prisma.file.findMany({
    where: { id: { in: fileIds }, userId, deletedAt: null, OR: [
      { status: 'active', pendingSha256: null }, { status: integrityFailed },
    ] },
    select: { ...thumbnailSourceSelect, status: true },
  })
  return res.set('Cache-Control', 'private, no-store').json({ files: files.map(file => ({
    id: file.id, mimeType: file.mimeType, thumbnailVersion: thumbnailVersion(file),
    ...(file.status === integrityFailed && { integrityError: uploadDigestMismatch }),
  })) })
}

const moveBatchSchema = batchFileSchema.extend({ folderId: z.string().nullable().optional() })

export async function moveBatchFiles(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const body = moveBatchSchema.parse(req.body)
  if (typeof body.folderId === 'string' && body.folderId !== '') {
    await prisma.folder.findFirstOrThrow({
      where: { id: body.folderId, userId, deletedAt: null },
    })
  }
  const result = await prisma.file.updateMany({
    where: { id: { in: body.fileIds }, userId, status: ownerFileStatus },
    data: { folderId: body.folderId ?? null, localPlacement: true },
  })
  await createAuditLog(userId, {
    action: 'MOVE_FILES',
    entityType: 'file',
    metadata: {
      count: result.count,
      folderId: body.folderId,
    },
  })
  return res.json({ status: 'ok', moved: result.count })
}

export async function trashBatchFiles(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const body = batchFileSchema.parse(req.body)
  const files = await prisma.file.findMany({
    where: { id: { in: body.fileIds }, userId, status: ownerFileStatus },
    select: { id: true, name: true },
  })
  const result = await prisma.$transaction(async tx => {
    const updated = await tx.file.updateMany({
      where: { id: { in: body.fileIds }, userId, status: ownerFileStatus },
      data: { status: 'deleted', deletedAt: new Date(), providerMissing: false },
    })
    await tx.aiCanonicalPreview.deleteMany({ where: { userId, fileId: { in: body.fileIds } } })
    return updated
  })
  for (const file of files) {
    await createAuditLog(userId, {
      action: 'TRASH_FILE',
      entityType: 'file',
      entityId: file.id,
      metadata: { name: file.name },
    })
  }
  return res.json({ status: 'ok', deleted: result.count })
}
