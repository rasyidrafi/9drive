import { ownerFileStatus } from '../uploads/integrity.js'
import type { Prisma } from '@prisma/client'
import type { Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { fileDto } from './file-dto.js'
import { MAX_BATCH_FILE_IDS } from './file-route-batch.js'
import {
  buildFileListCursorWhere,
  buildFileListOrder,
  buildFileListWhere,
  type FileListQuery,
  parseFileListQuery,
  resolveFileListLimit,
} from './file-route-listing-query.js'
import { fileSearch } from './search.js'
import { galleryResidentGrants } from '../media/thumbnail-batch.js'

const FILE_PAGE_INCLUDE = {
  connectedAccount: { select: { id: true, email: true, provider: true } },
  folder: { select: { id: true, name: true } },
} satisfies Prisma.FileInclude
type FilePageRow = Prisma.FileGetPayload<{ include: typeof FILE_PAGE_INCLUDE }>
type FileSearchResult = Awaited<ReturnType<typeof fileSearch>>
type FolderCount = { folderId: string | null; _count: { _all: number } }
const DEFAULT_NUMBERED_PAGE_SIZE = 40

function wantsFolderCounts(query: FileListQuery): boolean {
  const hasFolder = query.folderId !== undefined && query.folderId !== ''
  return query.folderCounts !== undefined && !hasFolder && query.cursor === undefined
}

function loadFolderCounts(userId: string, query: FileListQuery) {
  return wantsFolderCounts(query)
    ? prisma.file.groupBy({
        by: ['folderId'],
        where: { userId, status: ownerFileStatus, folderId: { not: null } },
        _count: { _all: true },
      })
    : undefined
}

async function loadNumberedPage({ where, query, requestedPage }: {
  where: Prisma.FileWhereInput
  query: FileListQuery
  requestedPage: number
}) {
  const size = query.limit ?? DEFAULT_NUMBERED_PAGE_SIZE
  // WHY: Count and read the same snapshot so a concurrent deletion cannot empty a clamped page.
  return await prisma.$transaction(async (tx) => {
    const total = await tx.file.count({ where })
    const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / size)))
    const rows = await tx.file.findMany({
      where,
      include: FILE_PAGE_INCLUDE,
      orderBy: buildFileListOrder(query, size),
      skip: (page - 1) * size,
      take: size,
    })
    return { total, page, rows }
  }, { isolationLevel: 'RepeatableRead' })
}

async function loadFilePage(input: {
  userId: string
  query: FileListQuery
  where: Prisma.FileWhereInput
  pageWhere: Prisma.FileWhereInput
  limit: number | undefined
}) {
  const [rows, total, counts] = await Promise.all([
    prisma.file.findMany({
      where: input.pageWhere,
      include: FILE_PAGE_INCLUDE,
      orderBy: buildFileListOrder(input.query, input.limit),
      ...(input.limit !== undefined ? { take: input.limit + 1 } : {}),
    }),
    input.limit !== undefined ? prisma.file.count({ where: input.where }) : undefined,
    loadFolderCounts(input.userId, input.query),
  ])
  return { rows, total, counts }
}

function fileResponse(file: FilePageRow, search: FileSearchResult | undefined) {
  const matchedTasks = search?.evidence.get(file.id)
  return { ...fileDto(file), ...(matchedTasks !== undefined ? { matchedTasks } : {}) }
}

async function formatFileListResponse(input: {
  userId: string
  sessionId: string
  rows: FilePageRow[]
  total: number | undefined
  counts: FolderCount[] | undefined
  search: FileSearchResult | undefined
  limit: number | undefined
  pageNumber?: number
}) {
  const { rows, limit, search } = input
  const page = limit === undefined ? rows : rows.slice(0, limit)
  const thumbnailGrants = await galleryResidentGrants({ userId: input.userId, sessionId: input.sessionId }, page.map(file => file.id))
  const files = page.map((file) => fileResponse(file, search))
  const pagination =
    input.pageNumber !== undefined
      ? { total: input.total, nextCursor: null, page: input.pageNumber }
      : limit === undefined
        ? {}
        : {
            total: input.total,
            nextCursor: rows.length > limit ? page[limit - 1].id : null,
          }
  const folderCounts =
    input.counts === undefined
      ? {}
      : {
          folderCounts: Object.fromEntries(
            input.counts.flatMap((row) =>
              row.folderId === null ? [] : [[row.folderId, row._count._all]],
            ),
          ),
        }
  return { files, ...pagination, ...folderCounts, thumbnailGrants }
}

export async function listFiles(req: AuthRequest, res: Response) {
  res.set('Cache-Control', 'private, no-store')
  const query = parseFileListQuery(req.query)
  const userId = authenticatedUser(req).id
  const searchTerm = query.q
  const search =
    searchTerm !== undefined && searchTerm !== '' ? await fileSearch(userId, searchTerm) : undefined
  const where = buildFileListWhere({ userId, query, search })
  if (query.idsOnly !== undefined) {
    const rows = await prisma.file.findMany({ where, select: { id: true }, take: MAX_BATCH_FILE_IDS + 1 })
    if (rows.length > MAX_BATCH_FILE_IDS) {
      return res.status(HTTP.BAD_REQUEST).json({
        code: 'FILE_SELECTION_LIMIT',
        message: `More than ${MAX_BATCH_FILE_IDS} files match. Narrow your filters or select files individually.`,
      })
    }
    return res.json({ ids: rows.map((row) => row.id) })
  }
  if (query.page !== undefined) {
    const [{ rows, page, total }, counts] = await Promise.all([
      loadNumberedPage({ where, query, requestedPage: query.page }),
      loadFolderCounts(userId, query),
    ])
    return res.json(await formatFileListResponse({ userId, sessionId: authenticatedUser(req).sessionId, rows, total, counts, search, limit: undefined, pageNumber: page }))
  }
  const limit = resolveFileListLimit(query)
  const pageWhere = await buildFileListCursorWhere({ where, query })
  if (pageWhere === null) {
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'INVALID_CURSOR',
      message: 'The cursor does not match this file listing.',
    })
  }
  const { rows, total, counts } = await loadFilePage({ userId, query, where, pageWhere, limit })
  return res.json(await formatFileListResponse({ userId, sessionId: authenticatedUser(req).sessionId, rows, total, counts, search, limit }))
}
