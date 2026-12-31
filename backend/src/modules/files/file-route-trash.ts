import { hasDigestMismatch, integrityFailed, ownerFileStatus } from '../uploads/integrity.js'
import type { Prisma } from '@prisma/client'
import type { Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { createAuditLog } from '../../utils/audit.js'
import { HTTP } from '../../utils/http-status.js'
import { moveGoogleFileToAppFolder } from '../google/google.service.js'
import { fileDto } from './file-dto.js'
import { batchFileSchema } from './file-route-batch.js'

const MAX_TRASH_SEARCH_LENGTH = 255
const MAX_TRASH_PAGE_SIZE = 100
const DEFAULT_TRASH_PAGE_SIZE = 40
const MAX_TRASH_CURSOR_LENGTH = 191
type BatchFailure = { fileId: string; message: string }
type RestoreFile = Prisma.FileGetPayload<{
  include: { connectedAccount: true; folder: { select: { deletedAt: true } } }
}>

const trashQuerySchema = z.object({
  ['q']: z.string().trim().max(MAX_TRASH_SEARCH_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_TRASH_PAGE_SIZE).default(DEFAULT_TRASH_PAGE_SIZE),
  cursor: z.string().min(1).max(MAX_TRASH_CURSOR_LENGTH).optional(),
  sort: z.enum(['newest', 'oldest', 'name', 'name-desc', 'largest', 'smallest']).default('newest'),
})

type TrashSort = z.infer<typeof trashQuerySchema>['sort']
const trashAnchorSelect = { id: true, name: true, sizeBytes: true, deletedAt: true } satisfies Prisma.FileSelect
type TrashAnchor = Prisma.FileGetPayload<{ select: typeof trashAnchorSelect }>

function trashSort(sort: TrashSort) {
  const key = sort === 'name' || sort === 'name-desc' ? 'name'
    : sort === 'largest' || sort === 'smallest' ? 'sizeBytes' : 'deletedAt'
  const descending = sort === 'newest' || sort === 'name-desc' || sort === 'largest'
  return { key, descending } as const
}

function trashAfter(anchor: TrashAnchor, { key, descending }: ReturnType<typeof trashSort>): Prisma.FileWhereInput {
  const op = descending ? 'lt' : 'gt'
  const value = key === 'name' ? anchor.name : key === 'sizeBytes' ? anchor.sizeBytes : anchor.deletedAt
  const sameKey = { [key]: value, id: { [op]: anchor.id } }
  if (value === null) {
    // WHY: MySQL sorts NULLs first ascending and last descending.
    return { OR: descending ? [sameKey] : [sameKey, { deletedAt: { not: null } }] }
  }
  const after = { [key]: { [op]: value } }
  return { OR: key === 'deletedAt' && descending ? [sameKey, after, { deletedAt: null }] : [sameKey, after] }
}

export async function listTrash(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const query = trashQuerySchema.parse(req.query)
  res.set('Cache-Control', 'private, no-store')
  const where: Prisma.FileWhereInput = {
    userId, status: 'deleted',
    ...(query.q !== undefined && query.q !== '' ? { name: { contains: query.q } } : {}),
  }
  const sort = trashSort(query.sort)
  const anchor = query.cursor === undefined ? undefined : await prisma.file.findFirst({
    where: { ...where, id: query.cursor }, select: trashAnchorSelect,
  })
  if (anchor === null) {
    return res.status(HTTP.BAD_REQUEST).json({ code: 'INVALID_CURSOR', message: 'Trash changed. Return to the first page to continue.' })
  }
  const direction = sort.descending ? 'desc' : 'asc'
  const files = await prisma.file.findMany({
    where: anchor === undefined ? where : { AND: [where, trashAfter(anchor, sort)] },
    include: {
      connectedAccount: { select: { id: true, email: true, provider: true } },
      folder: { select: { id: true, name: true } },
    },
    orderBy: [{ [sort.key]: direction }, { id: direction }],
    take: query.limit + 1,
  })
  const page = files.slice(0, query.limit)
  return res.json({
    files: page.map((file) => fileDto(file)),
    nextCursor: files.length > query.limit ? page[page.length - 1].id : null,
  })
}

async function restoreOneFile(input: {
  file: RestoreFile
  ownerId: string
  restoredIds: string[]
  failed: BatchFailure[]
}) {
  const { file, ownerId, restoredIds, failed } = input
  try {
    // WHY: Folders can't be restored, so files from a deleted folder come back at the root.
    const folderDeleted = Boolean(file.folder?.deletedAt)
    if (folderDeleted && file.provider === 'google_drive') {
      await moveGoogleFileToAppFolder(file.connectedAccount, file.providerFileId)
    }
    await prisma.file.update({
      where: { id: file.id, userId: ownerId, status: 'deleted', deletedAt: file.deletedAt },
      data: {
        status: hasDigestMismatch(file) ? integrityFailed : 'active',
        deletedAt: null,
        providerMissing: false,
        ...(folderDeleted ? { folderId: null, localPlacement: true } : {}),
      },
    })
    restoredIds.push(file.id)
    await createAuditLog(ownerId, {
      action: 'RESTORE_FILE',
      entityType: 'file',
      entityId: file.id,
      metadata: { name: file.name },
    })
  } catch (error) {
    console.error(
      `Failed to restore file ${file.id}:`,
      error instanceof Error ? error.message : error,
    )
    failed.push({
      fileId: file.id,
      message: 'This file could not be restored from its storage account.',
    })
  }
}

export async function restoreBatchFiles(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const body = batchFileSchema.parse(req.body)
  const files = await prisma.file.findMany({
    where: { id: { in: body.fileIds }, userId, status: 'deleted' },
    include: { connectedAccount: true, folder: { select: { deletedAt: true } } },
  })
  const restoredIds: string[] = []
  const failed: BatchFailure[] = []
  for (const file of files) {
    await restoreOneFile({ file, ownerId: userId, restoredIds, failed })
  }
  if (restoredIds.length === 0 && failed.length > 0) {
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'FILES_RESTORE_FAILED',
      message: 'No files were restored.',
      restored: 0,
      restoredIds,
      failed,
    })
  }
  return res.json({ status: 'ok', restored: restoredIds.length, restoredIds, failed })
}

export async function trashFile(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const file = await prisma.file.findFirstOrThrow({
    where: { id: String(req.params.id), userId, status: ownerFileStatus },
  })
  await prisma.$transaction(async tx => {
    await tx.file.update({
      where: { id: file.id, userId, status: ownerFileStatus, deletedAt: null },
      data: { status: 'deleted', deletedAt: new Date(), providerMissing: false },
    })
    await tx.aiCanonicalPreview.deleteMany({ where: { userId, fileId: file.id } })
  })
  await createAuditLog(userId, {
    action: 'TRASH_FILE',
    entityType: 'file',
    entityId: file.id,
    metadata: { name: file.name },
  })
  return res.json({ status: 'ok' })
}
