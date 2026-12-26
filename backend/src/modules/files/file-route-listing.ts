import type { Prisma } from '@prisma/client'
import type { Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { fileDto } from './file-dto.js'
import {
  buildFileListCursorWhere,
  buildFileListOrder,
  buildFileListWhere,
  type FileListQuery,
  parseFileListQuery,
  resolveFileListLimit,
} from './file-route-listing-query.js'
import { fileSearch } from './search.js'

const FILE_PAGE_INCLUDE = {
  connectedAccount: { select: { id: true, email: true, provider: true } },
  folder: { select: { id: true, name: true } },
} satisfies Prisma.FileInclude
type FilePageRow = Prisma.FileGetPayload<{ include: typeof FILE_PAGE_INCLUDE }>
type FileSearchResult = Awaited<ReturnType<typeof fileSearch>>
type FolderCount = { folderId: string | null; _count: { _all: number } }

function wantsFolderCounts(query: FileListQuery): boolean {
  const hasFolder = query.folderId !== undefined && query.folderId !== ''
  return query.folderCounts !== undefined && !hasFolder && query.cursor === undefined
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
    wantsFolderCounts(input.query)
      ? prisma.file.groupBy({
          by: ['folderId'],
          where: { userId: input.userId, status: 'active', folderId: { not: null } },
          _count: { _all: true },
        })
      : undefined,
  ])
  return { rows, total, counts }
}

function fileResponse(file: FilePageRow, search: FileSearchResult | undefined) {
  const matchedTasks = search?.evidence.get(file.id)
  return matchedTasks !== undefined ? { ...fileDto(file), matchedTasks } : fileDto(file)
}

function formatFileListResponse(input: {
  rows: FilePageRow[]
  total: number | undefined
  counts: FolderCount[] | undefined
  search: FileSearchResult | undefined
  limit: number | undefined
}) {
  const { rows, limit, search } = input
  const page = limit === undefined ? rows : rows.slice(0, limit)
  const files = page.map((file) => fileResponse(file, search))
  const pagination =
    limit === undefined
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
  return { files, ...pagination, ...folderCounts }
}

export async function listFiles(req: AuthRequest, res: Response) {
  const query = parseFileListQuery(req.query)
  const userId = authenticatedUser(req).id
  const searchTerm = query.q
  const search =
    searchTerm !== undefined && searchTerm !== '' ? await fileSearch(userId, searchTerm) : undefined
  if (search !== undefined) res.set('Cache-Control', 'private, no-store')
  const where = buildFileListWhere({ userId, query, search })
  if (query.idsOnly !== undefined) {
    const rows = await prisma.file.findMany({ where, select: { id: true } })
    return res.json({ ids: rows.map((row) => row.id) })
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
  return res.json(formatFileListResponse({ rows, total, counts, search, limit }))
}
