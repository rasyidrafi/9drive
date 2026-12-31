import { ownerFileStatus } from '../uploads/integrity.js'
import type { Prisma } from '@prisma/client'
import { type Response, Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  type AuthRequest,
  authenticatedUser,
  requireAuth,
} from '../../middleware/auth.middleware.js'
import { createAuditLog } from '../../utils/audit.js'
import { HTTP } from '../../utils/http-status.js'
import {
  createProviderFolder,
  findFolderAccount,
  repairProviderFolder,
  updateProviderFolder,
} from './folder-provider.js'

const DEFAULT_FOLDER_COLOR = '#3b82f6'
const DEFAULT_FOLDER_ICON_URL = 'https://api.iconify.design/lucide:folder.svg'
const MAX_ICON_URL_LENGTH = 2048
const MAX_COLOR_LENGTH = 64
const MAX_FOLDER_NAME_LENGTH = 255
const RECENT_FOLDER_LIMIT = 4
const iconUrlSchema = z
  .string()
  .url()
  .startsWith('https://api.iconify.design/lucide:')
  .max(MAX_ICON_URL_LENGTH)
const colorSchema = z
  .string()
  .regex(/^(#[0-9a-fA-F]{6}|text-[a-z]+-[0-9]+)$/)
  .max(MAX_COLOR_LENGTH)
const createSchema = z.object({
  name: z.string().min(1).max(MAX_FOLDER_NAME_LENGTH),
  color: colorSchema.optional(),
  iconUrl: iconUrlSchema.nullable().optional(),
  parentId: z.string().nullable().optional(),
})
const updateSchema = createSchema.partial()
const listingSchema = z.object({
  parentId: z.string().nullable().optional(),
  all: z.string().optional(),
})
const recentSchema = z.object({
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative()).optional(),
})

const folderSelect = {
  id: true,
  name: true,
  color: true,
  iconUrl: true,
  parentId: true,
  providerFolderId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.FolderSelect

function serializeFolder(folder: Prisma.FolderGetPayload<{ select: typeof folderSelect }>) {
  return {
    ...folder,
    providerFolderId: folder.providerFolderId ?? null,
    createdAt: folder.createdAt.toISOString(),
    updatedAt: folder.updatedAt.toISOString(),
  }
}

async function listFolders(req: AuthRequest, res: Response) {
  const query = listingSchema.parse(req.query)
  const userId = authenticatedUser(req).id
  const folders = await prisma.folder.findMany({
    where: {
      userId,
      deletedAt: null,
      ...(query.all === '1' ? {} : { parentId: query.parentId ?? null }),
    },
    select: folderSelect,
    orderBy: { updatedAt: 'desc' },
  })
  return res.json({ folders: folders.map(serializeFolder) })
}

async function listRecentFolders(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const query = recentSchema.parse(req.query)
  const limit = Math.min(query.limit ?? RECENT_FOLDER_LIMIT, RECENT_FOLDER_LIMIT)
  const folders = await prisma.folder.findMany({
    where: { userId, deletedAt: null },
    select: folderSelect,
    orderBy: { updatedAt: 'desc' },
    take: limit,
  })
  return res.json({ folders: folders.map(serializeFolder) })
}

async function repairFolder(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const folder = await prisma.folder.findFirstOrThrow({
    where: { id: String(req.params.id), userId, deletedAt: null },
    select: { id: true, name: true, parentId: true, providerFolderId: true },
  })
  const providerFolderId = await repairProviderFolder(folder, userId)
  if (providerFolderId === null) {
    return res.status(HTTP.CONFLICT).json({
      code: 'FOLDER_LINK_UNAVAILABLE', message: 'Could not link this folder. Check your Google Drive connection, then try again.',
    })
  }
  return res.json({ providerFolderId })
}

function findActiveFolder(folderId: string, userId: string) {
  return prisma.folder.findFirstOrThrow({
    where: { id: folderId, userId, deletedAt: null },
    include: { connectedAccount: true },
  })
}

function findCreationParent(parentId: string | null | undefined, userId: string) {
  if (typeof parentId !== 'string' || parentId === '') return null
  return prisma.folder.findFirstOrThrow({
    where: { id: parentId, userId, deletedAt: null },
    select: { providerFolderId: true, connectedAccountId: true },
  })
}

async function createFolder(req: AuthRequest, res: Response) {
  const body = createSchema.parse(req.body)
  const userId = authenticatedUser(req).id
  const parent = await findCreationParent(body.parentId, userId)
  const account = await findFolderAccount(userId)
  const providerFolderId =
    account === null
      ? null
      : await createProviderFolder(account, {
          name: body.name,
          parentProviderId: parent?.connectedAccountId === account.id ? parent.providerFolderId : null,
        })
  const folder = await prisma.folder.create({
    data: {
      userId,
      name: body.name,
      color: body.color ?? DEFAULT_FOLDER_COLOR,
      iconUrl: body.iconUrl ?? DEFAULT_FOLDER_ICON_URL,
      parentId: body.parentId ?? null,
      providerFolderId,
      connectedAccountId: account?.id ?? null,
    },
    select: folderSelect,
  })
  await createAuditLog(userId, { action: 'CREATE_FOLDER', entityType: 'folder', entityId: folder.id, metadata: { name: folder.name } })
  return res.status(HTTP.CREATED).json({ folder: serializeFolder(folder) })
}

async function descendantFolderIds(rootId: string, userId: string) {
  const folders = await prisma.folder.findMany({
    where: { userId, deletedAt: null },
    select: { id: true, parentId: true },
  })
  const ids = new Set([rootId])
  let changed = true
  while (changed) {
    changed = false
    for (const folder of folders) {
      if (
        folder.parentId !== null &&
        folder.parentId !== '' &&
        ids.has(folder.parentId) &&
        !ids.has(folder.id)
      ) {
        ids.add(folder.id)
        changed = true
      }
    }
  }
  return ids
}

async function isDescendantParent(
  parentId: string | null | undefined,
  scope: { folderId: string; userId: string },
) {
  if (typeof parentId !== 'string' || parentId === '') return false
  await prisma.folder.findFirstOrThrow({
    where: { id: parentId, userId: scope.userId, deletedAt: null },
  })
  return (await descendantFolderIds(scope.folderId, scope.userId)).has(parentId)
}

async function updateFolder(req: AuthRequest, res: Response) {
  const body = updateSchema.parse(req.body)
  const folderId = String(req.params.id)
  if (body.parentId === folderId) {
    return res
      .status(HTTP.BAD_REQUEST)
      .json({ code: 'FOLDER_INVALID_PARENT', message: 'Folder cannot be moved into itself.' })
  }
  const userId = authenticatedUser(req).id
  const folderRecord = await findActiveFolder(folderId, userId)
  if (await isDescendantParent(body.parentId, { folderId, userId })) {
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'FOLDER_INVALID_PARENT',
      message: 'Folder cannot be moved into itself or a child folder.',
    })
  }
  await updateProviderFolder(folderRecord, body)
  const folder = await prisma.folder.updateMany({
    where: { id: folderId, userId, deletedAt: null },
    data: {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.color !== undefined ? { color: body.color } : {}),
      ...(body.iconUrl !== undefined ? { iconUrl: body.iconUrl } : {}),
      ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
    },
  })
  if (folder.count === 0)
    return res
      .status(HTTP.NOT_FOUND)
      .json({ code: 'FOLDER_NOT_FOUND', message: 'Folder not found.' })
  const updated = await prisma.folder.findFirstOrThrow({
    where: { id: folderId, userId },
    select: folderSelect,
  })
  await createAuditLog(userId, { action: 'UPDATE_FOLDER', entityType: 'folder', entityId: updated.id, metadata: {
    name: updated.name,
    updates: body,
  } })
  return res.json({ folder: serializeFolder(updated) })
}

async function deleteFolder(req: AuthRequest, res: Response) {
  const rootId = String(req.params.id)
  const userId = authenticatedUser(req).id
  const root = await prisma.folder.findFirstOrThrow({
    where: { id: rootId, userId, deletedAt: null },
  })
  const folderIds = [...(await descendantFolderIds(root.id, userId))]
  // WHY: Trash must be reversible; provider copies stay until permanent deletion.
  const deletedAt = new Date()
  await prisma.$transaction([
    prisma.file.updateMany({
      where: { userId, status: ownerFileStatus, folderId: { in: folderIds } },
      data: { status: 'deleted', deletedAt, providerMissing: false },
    }),
    prisma.aiCanonicalPreview.deleteMany({ where: { userId, file: { folderId: { in: folderIds }, status: 'deleted', deletedAt } } }),
    prisma.folder.updateMany({ where: { id: { in: folderIds }, userId }, data: { deletedAt } }),
  ])
  await createAuditLog(userId, { action: 'DELETE_FOLDER', entityType: 'folder', entityId: root.id, metadata: { name: root.name } })
  return res.json({ status: 'ok' })
}

export const folderRouter = Router()
folderRouter.use(requireAuth)
folderRouter.get('/', listFolders)
folderRouter.get('/recent', listRecentFolders)
folderRouter.post('/', createFolder)
folderRouter.post('/:id/provider-link', repairFolder)
folderRouter.patch('/:id', updateFolder)
folderRouter.delete('/:id', deleteFolder)
