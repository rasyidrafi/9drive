import { ownerFileStatus } from '../uploads/integrity.js'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'

const MAX_SEARCH_LENGTH = 255
const MAX_PAGE_SIZE = 200

const kindSchema = z.enum(['image', 'video', 'media', 'pdf', 'doc', 'archive'])
type FileKind = z.infer<typeof kindSchema>

const mimeTypesByKind = new Map<Exclude<FileKind, 'media'>, string[]>([
  ['image', ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml']],
  ['video', ['video/mp4', 'video/mpeg', 'video/ogg', 'video/quicktime', 'video/webm']],
  ['pdf', ['application/pdf']],
  [
    'doc',
    [
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
    ],
  ],
  [
    'archive',
    [
      'application/zip',
      'application/x-rar-compressed',
      'application/x-tar',
      'application/x-7z-compressed',
    ],
  ],
])

const fileListQuerySchema = z.object({
  folderId: z.string().optional(),
  rootOnly: z.literal('1').optional(),
  ['q']: z.string().trim().max(MAX_SEARCH_LENGTH).optional(),
  kind: kindSchema.optional(),
  accountId: z.string().optional(),
  minSize: z.coerce.number().optional(),
  maxSize: z.coerce.number().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_PAGE_SIZE))
    .optional(),
  cursor: z.string().min(1).optional(),
  page: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).optional(),
  sort: z.enum(['newest', 'oldest', 'name', 'name-desc', 'largest', 'smallest']).optional(),
  starred: z.literal('1').optional(),
  idsOnly: z.literal('1').optional(),
  fileId: z.string().min(1).optional(),
  folderCounts: z.literal('1').optional(),
}).refine(query => query.page === undefined || query.cursor === undefined, {
  path: ['page'],
  message: 'Use either a page number or a cursor, not both.',
})

export type FileListQuery = z.infer<typeof fileListQuerySchema>
type ListingSearch = { filter: Prisma.FileWhereInput }
type CursorAnchor = { id: string; createdAt: Date; name: string; sizeBytes: bigint }

export function parseFileListQuery(input: unknown) {
  return fileListQuerySchema.parse(input)
}

function hasText(value: string | undefined): value is string {
  return value !== undefined && value !== ''
}

function kindFilter(kind: FileKind | undefined): Prisma.FileWhereInput {
  if (kind === undefined) return {}
  if (kind === 'media') {
    return { OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }] }
  }
  return { mimeType: { in: mimeTypesByKind.get(kind) ?? [] } }
}

function sizeFilter(query: FileListQuery): Prisma.FileWhereInput {
  if (query.minSize === undefined && query.maxSize === undefined) return {}
  return {
    sizeBytes: {
      ...(query.minSize !== undefined ? { gte: BigInt(query.minSize) } : {}),
      ...(query.maxSize !== undefined ? { lte: BigInt(query.maxSize) } : {}),
    },
  }
}

function dateFilter(query: FileListQuery): Prisma.FileWhereInput {
  if (query.startDate === undefined && query.endDate === undefined) return {}
  return {
    createdAt: {
      ...(query.startDate !== undefined ? { gte: new Date(query.startDate) } : {}),
      ...(query.endDate !== undefined ? { lt: new Date(query.endDate) } : {}),
    },
  }
}

export function buildFileListWhere(input: {
  userId: string
  query: FileListQuery
  search?: ListingSearch
}): Prisma.FileWhereInput {
  const { userId, query, search } = input
  const folderId = hasText(query.folderId) ? query.folderId : query.rootOnly === '1' ? null : undefined
  return {
    userId,
    status: ownerFileStatus,
    ...(folderId !== undefined ? { folderId } : {}),
    ...(search?.filter ?? {}),
    ...(query.fileId !== undefined ? { id: query.fileId } : {}),
    ...(query.starred !== undefined ? { starred: true } : {}),
    ...(hasText(query.accountId) ? { connectedAccountId: query.accountId } : {}),
    ...kindFilter(query.kind),
    ...sizeFilter(query),
    ...dateFilter(query),
  }
}

export function buildFileListOrder(
  query: FileListQuery,
  limit: number | undefined,
): Prisma.FileOrderByWithRelationInput | Prisma.FileOrderByWithRelationInput[] {
  if (query.sort === 'name') return [{ name: 'asc' }, { id: 'asc' }]
  if (query.sort === 'name-desc') return [{ name: 'desc' }, { id: 'desc' }]
  if (query.sort === 'largest') return [{ sizeBytes: 'desc' }, { id: 'desc' }]
  if (query.sort === 'smallest') return [{ sizeBytes: 'asc' }, { id: 'asc' }]
  const direction = query.sort === 'oldest' ? 'asc' : 'desc'
  if (limit !== undefined || query.sort !== undefined) {
    return [{ createdAt: direction }, { id: direction }]
  }
  return { createdAt: 'desc' }
}

export function resolveFileListLimit(query: FileListQuery): number | undefined {
  if (query.limit !== undefined) return query.limit
  return query.cursor === undefined ? undefined : MAX_PAGE_SIZE
}

function cursorAfter(anchor: CursorAnchor, query: FileListQuery): Prisma.FileWhereInput[] {
  if (query.sort === 'largest' || query.sort === 'smallest') {
    const op = query.sort === 'largest' ? 'lt' : 'gt'
    return [{ sizeBytes: { [op]: anchor.sizeBytes } }, { sizeBytes: anchor.sizeBytes, id: { [op]: anchor.id } }]
  }
  if (query.sort === 'name-desc') {
    return [{ name: { lt: anchor.name } }, { name: anchor.name, id: { lt: anchor.id } }]
  }
  if (query.sort === 'name') {
    return [{ name: { gt: anchor.name } }, { name: anchor.name, id: { gt: anchor.id } }]
  }
  if (query.sort === 'oldest') {
    return [
      { createdAt: { gt: anchor.createdAt } },
      { createdAt: anchor.createdAt, id: { gt: anchor.id } },
    ]
  }
  return [
    { createdAt: { lt: anchor.createdAt } },
    { createdAt: anchor.createdAt, id: { lt: anchor.id } },
  ]
}

export async function buildFileListCursorWhere(input: {
  where: Prisma.FileWhereInput
  query: FileListQuery
}): Promise<Prisma.FileWhereInput | null> {
  const { where, query } = input
  if (query.cursor === undefined) return where
  const anchor = await prisma.file.findFirst({
    where: { AND: [where, { id: query.cursor }] },
    select: { id: true, createdAt: true, name: true, sizeBytes: true },
  })
  if (anchor === null) return null
  const after = cursorAfter(anchor, query)
  return { AND: [where, { OR: after }] }
}
