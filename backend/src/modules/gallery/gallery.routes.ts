import { Prisma } from '@prisma/client'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  type AuthRequest,
  authenticatedUser,
  requireAuth,
} from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { galleryEvidence } from '../files/search.js'
import { isCurrentSourceCompressed, type ThumbnailSource, thumbnailVersion } from '../media/version.js'
import { galleryResidentGrants } from '../media/thumbnail-batch.js'
import { decodeAttributeCursor, decodeGalleryCursor, encodeAttributeCursor, encodeGalleryCursor } from './cursor.js'

export { decodeGalleryCursor, encodeGalleryCursor, type GalleryCursor } from './cursor.js'

export const galleryRouter = Router()
galleryRouter.use(requireAuth)

const DEFAULT_LIMIT = 60
const MAX_LIMIT = 100
const MAX_CURSOR_LENGTH = 4096
const MAX_SEARCH_LENGTH = 255
const MAX_ALBUM_ID_LENGTH = 191
const MAX_TZ_OFFSET_MINUTES = 840
const SECONDS_PER_DAY = 86_400
const MILLISECONDS_PER_SECOND = 1000
const MILLISECONDS_PER_MINUTE = 60_000
const MILLISECONDS_PER_DAY = SECONDS_PER_DAY * MILLISECONDS_PER_SECOND
const EXTRA_ROW = 1
const DEFAULT_THUMBNAIL_POSITION = 0.5

/* WHY: All parameters are optional. `tzOffset` follows JavaScript's Date#getTimezoneOffset():
   minutes behind UTC for local time (UTC+2 => -120, UTC-5 => 300). It only matters when `q` is a
   full YYYY-MM-DD local calendar date. */
const galleryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  page: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  before: z.literal('1').optional(),
  kind: z.enum(['all', 'photo', 'video']).default('all'),
  order: z.enum(['asc', 'desc', 'name', 'name-desc', 'largest', 'smallest']).default('desc'),
  'q': z.string().trim().max(MAX_SEARCH_LENGTH).optional(),
  starred: z.enum(['1', 'true', '0', 'false']).optional(),
  albumId: z.string().trim().min(1).max(MAX_ALBUM_ID_LENGTH).optional(),
  tzOffset: z.coerce
    .number()
    .int()
    .min(-MAX_TZ_OFFSET_MINUTES)
    .max(MAX_TZ_OFFSET_MINUTES)
    .default(0),
})

type GalleryQuery = z.infer<typeof galleryQuerySchema>

/* DESIGN: UTC range [start, end) covering one local calendar day. Local wall time is UTC minus
   `tzOffset` minutes, so local midnight is Date.UTC(...) plus the offset. Returns null for
   anything that is not a real YYYY-MM-DD date. */
export function localDayRangeUtc(
  date: string,
  tzOffset: number,
): { start: Date; end: Date } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const startMs = Date.UTC(year, month - 1, day) + tzOffset * MILLISECONDS_PER_MINUTE
  const wall = new Date(startMs - tzOffset * MILLISECONDS_PER_MINUTE)
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() !== month - 1 ||
    wall.getUTCDate() !== day
  ) {
    return null
  }
  return { start: new Date(startMs), end: new Date(startMs + MILLISECONDS_PER_DAY) }
}

/* WHY: Prisma returns Date instances; accepting strings keeps serialization safe for rows that
   already carry ISO strings. */
function toIsoString(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

// WHY: Escape LIKE wildcards so a search term matches literally (! is the escape char).
function escapeLikeTerm(term: string): string {
  return term.replace(/[!%_]/g, (character) => `!${character}`)
}

type GalleryRow = ThumbnailSource & {
  sizeBytes: bigint
  id: string
  name: string
  mimeType: string
  createdAt: Date
  capturedAt: Date | null
  galleryAt: Date
  starred: boolean
  compressedVersion: string | null
  /* WHY: Position columns are NOT NULL in the schema, but rows projected without them arrive
     undefined; the DTO defaults those to center. */
  thumbnailPositionX: number | undefined
  thumbnailPositionY: number | undefined
}

function isStarredFilterActive(starred: GalleryQuery['starred']): boolean {
  return starred === '1' || starred === 'true'
}

function kindCondition(kind: GalleryQuery['kind']): Prisma.Sql {
  if (kind === 'photo') return Prisma.sql`files.mime_type LIKE 'image/%'`
  if (kind === 'video') return Prisma.sql`files.mime_type LIKE 'video/%'`
  return Prisma.sql`(files.mime_type LIKE 'image/%' OR files.mime_type LIKE 'video/%')`
}

function albumCondition(albumId: string, userId: string): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM album_files
    INNER JOIN albums ON albums.id = album_files.album_id
    WHERE album_files.file_id = files.id
      AND album_files.album_id = ${albumId}
      AND albums.user_id = ${userId}
  )`
}

// WHY: A full ISO date also matches the half-open local day range.
function searchCondition(input: { userId: string; tzOffset: number; searchTerm: string }): Prisma.Sql {
  const { searchTerm } = input
  const evidence = galleryEvidence(input.userId, searchTerm)
  const range = localDayRangeUtc(searchTerm, input.tzOffset)
  const name = Prisma.sql`files.name LIKE ${`%${escapeLikeTerm(searchTerm)}%`} ESCAPE '!'`
  const nameOrDate =
    range === null
      ? name
      : Prisma.sql`(${name} OR (files.gallery_at >= ${range.start} AND files.gallery_at < ${range.end}))`
  return evidence === undefined ? nameOrDate : Prisma.sql`(${nameOrDate} OR ${evidence})`
}

function orderColumn(order: GalleryQuery['order']) {
  if (order === 'name' || order === 'name-desc') return Prisma.sql`files.name`
  if (order === 'largest' || order === 'smallest') return Prisma.sql`files.size_bytes`
  return Prisma.sql`files.gallery_at`
}

function nextCursor(row: GalleryRow, order: GalleryQuery['order']) {
  return order === 'asc' || order === 'desc' ? encodeGalleryCursor(row) : encodeAttributeCursor(row, order)
}

function cursorCondition(input: { cursor: string; cursorOp: Prisma.Sql; order: GalleryQuery['order'] }): Prisma.Sql {
  if (input.order !== 'asc' && input.order !== 'desc') {
    const { id, value } = decodeAttributeCursor(input.cursor, input.order)
    const column = orderColumn(input.order)
    return Prisma.sql`(${column} ${input.cursorOp} ${value} OR (${column} = ${value} AND files.id ${input.cursorOp} ${id}))`
  }
  const cursor = decodeGalleryCursor(input.cursor)
  /* WHY: MySQL 8.4 scanned the preceding pages for a row-value comparison. Spell out the two
     ranges so even a burst with identical timestamps can seek on the final ID column rather than
     use an OFFSET. */
  return Prisma.sql`(files.gallery_at ${input.cursorOp} ${cursor.galleryAt}
    OR (files.gallery_at = ${cursor.galleryAt} AND files.id ${input.cursorOp} ${cursor.id}))`
}

/* WHY: MySQL 8.4 can choose an ordered full scan for the prepared LIMIT even when EXPLAIN with
   literals predicts a range seek. Only constrain the main timeline; sparse favorites and albums
   have other useful indexes. */
function indexHint(query: GalleryQuery): Prisma.Sql {
  if (query.order !== 'asc' && query.order !== 'desc') return Prisma.empty
  return query.albumId !== undefined || isStarredFilterActive(query.starred)
    ? Prisma.empty
    : Prisma.sql`FORCE INDEX (files_user_id_status_gallery_at_id_idx)`
}

function collectConditions(input: { userId: string; query: GalleryQuery }): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`files.user_id = ${input.userId}`,
    Prisma.sql`files.status = 'active'`,
    kindCondition(input.query.kind),
  ]
  if (isStarredFilterActive(input.query.starred)) {
    conditions.push(Prisma.sql`files.starred = TRUE`)
  }
  if (input.query.albumId !== undefined) {
    conditions.push(albumCondition(input.query.albumId, input.userId))
  }
  const searchTerm = input.query.q
  if (searchTerm !== undefined) {
    conditions.push(searchCondition({ userId: input.userId, tzOffset: input.query.tzOffset, searchTerm }))
  }
  return conditions
}

function combineConditions(conditions: Prisma.Sql[]): Prisma.Sql {
  return conditions.reduce(
    (accumulator, condition) => Prisma.sql`${accumulator} AND ${condition}`,
    Prisma.sql`WHERE 1 = 1`,
  )
}

/* WHY: Fetch one extra row instead of counting the whole library. Keep owner and active status
   first in the existing (user_id, status, gallery_at, id) index. */
export function buildGalleryQuery(userId: string, query: GalleryQuery): Prisma.Sql {
  const descending = ['desc', 'name-desc', 'largest'].includes(query.order) !== (query.before === '1')
  /* WHY: The only interpolated identifiers are these fixed literals, chosen from the validated
     enum -- never from user input. */
  const orderDir = Prisma.raw(descending ? 'DESC' : 'ASC')
  const cursorOp = descending ? Prisma.raw('<') : Prisma.raw('>')
  const conditions = collectConditions({ userId, query })
  if (query.cursor !== undefined) {
    conditions.push(cursorCondition({ cursor: query.cursor, cursorOp, order: query.order }))
  }
  const where = combineConditions(conditions)
  const hint = indexHint(query)

  return Prisma.sql`
    SELECT files.id AS id, files.name AS name, files.mime_type AS mimeType,
           files.created_at AS createdAt, files.captured_at AS capturedAt,
           files.gallery_at AS galleryAt, files.starred AS starred,
           files.user_id AS userId, files.provider AS provider,
           files.connected_account_id AS connectedAccountId, files.provider_file_id AS providerFileId,
           files.checksum AS checksum, files.size_bytes AS sizeBytes,
           files.status, files.deleted_at AS deletedAt, files.pending_sha256 AS pendingSha256, files.content_sha256 AS contentSha256,
           files.thumbnailPositionX, files.thumbnailPositionY,
           files.thumbnailOverrideVersion, files.thumbnailOverrideSource, files.compressedVersion
    FROM files ${hint}
    ${where}
    ORDER BY ${orderColumn(query.order)} ${orderDir}, files.id ${orderDir}
    LIMIT ${query.page === undefined ? query.limit + EXTRA_ROW : query.limit}
    ${query.page === undefined ? Prisma.empty : Prisma.sql`OFFSET ${(query.page - 1) * query.limit}`}
  `
}

export function buildGalleryCountQuery(userId: string, query: GalleryQuery): Prisma.Sql {
  return Prisma.sql`SELECT COUNT(*) AS total FROM files ${combineConditions(collectConditions({ userId, query }))}`
}

function toGalleryFile(file: GalleryRow) {
  return {
    id: file.id,
    name: file.name,
    sizeBytes: String(file.sizeBytes),
    mimeType: file.mimeType,
    createdAt: toIsoString(file.createdAt),
    capturedAt: toIsoString(file.capturedAt),
    galleryAt: toIsoString(file.galleryAt),
    starred: file.starred,
    compressed: isCurrentSourceCompressed(file),
    thumbnailPositionX: file.thumbnailPositionX ?? DEFAULT_THUMBNAIL_POSITION,
    thumbnailPositionY: file.thumbnailPositionY ?? DEFAULT_THUMBNAIL_POSITION,
    thumbnailVersion: thumbnailVersion(file),
  }
}

type GalleryListing = { userId: string; sessionId: string; query: GalleryQuery }

async function galleryPageFiles(scope: Omit<GalleryListing, 'query'>, rows: GalleryRow[]) {
  const thumbnailGrants = await galleryResidentGrants(scope, rows.map(row => row.id))
  return { files: rows.map(toGalleryFile), thumbnailGrants }
}

function pageBoundaries({ rows, order, hasPrevious, hasNext }: {
  rows: GalleryRow[]; order: GalleryQuery['order']; hasPrevious: boolean; hasNext: boolean
}) {
  return {
    previousCursor: hasPrevious && rows.length > 0 ? nextCursor(rows[0], order) : null,
    forwardCursor: hasNext && rows.length > 0 ? nextCursor(rows[rows.length - 1], order) : null,
  }
}

async function numberedGallery({ userId, sessionId, query }: GalleryListing, requestedPage: number) {
  const [count] = await prisma.$queryRaw<{ total: bigint }[]>(buildGalleryCountQuery(userId, query))
  const total = Number(count.total)
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / query.limit)))
  const rows = await prisma.$queryRaw<GalleryRow[]>(buildGalleryQuery(userId, { ...query, page }))
  return {
    ...await galleryPageFiles({ userId, sessionId }, rows), total, page, nextCursor: null,
    ...pageBoundaries({ rows, order: query.order, hasPrevious: page > 1, hasNext: page * query.limit < total }),
  }
}

async function seekGallery({ userId, sessionId, query }: GalleryListing) {
  const rows = await prisma.$queryRaw<GalleryRow[]>(buildGalleryQuery(userId, query))
  const hasMore = rows.length > query.limit
  const page = hasMore ? rows.slice(0, query.limit) : rows
  const before = query.before === '1'
  if (before) page.reverse()
  const hasCursor = query.cursor !== undefined
  const { previousCursor, forwardCursor } = pageBoundaries({
    rows: page, order: query.order, hasPrevious: before ? hasMore : hasCursor, hasNext: before || hasMore,
  })
  return {
    ...await galleryPageFiles({ userId, sessionId }, page), nextCursor: forwardCursor,
    ...(hasCursor ? { previousCursor } : {}),
  }
}

galleryRouter.get('/', async (req: AuthRequest, res) => {
  const query = galleryQuerySchema.parse(req.query)
  const { id: userId, sessionId } = authenticatedUser(req)

  res.set('Cache-Control', 'private, no-store')
  if (query.before === '1' && query.cursor === undefined) {
    return res.status(HTTP.BAD_REQUEST).json({ code: 'INVALID_PAGINATION', message: 'A cursor is required to seek backwards.' })
  }
  if (query.page !== undefined && query.cursor !== undefined) {
    return res.status(HTTP.BAD_REQUEST).json({ code: 'INVALID_PAGINATION', message: 'Choose a page or a cursor, not both.' })
  }
  const listing = { userId, sessionId, query }
  return res.json(query.page === undefined ? await seekGallery(listing) : await numberedGallery(listing, query.page))
})
