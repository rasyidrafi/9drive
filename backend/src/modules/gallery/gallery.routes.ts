import { galleryEvidence } from '../files/search.js'
import { Router } from 'express'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { thumbnailVersion, type ThumbnailSource } from '../media/version.js'

export const galleryRouter = Router()
galleryRouter.use(requireAuth)

// All parameters are optional. `tzOffset` follows JavaScript's
// Date#getTimezoneOffset(): minutes behind UTC for local time
// (UTC+2 => -120, UTC-5 => 300). It only matters when `q` is a full
// YYYY-MM-DD local calendar date.
const galleryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(60),
  cursor: z.string().min(1).max(1024).optional(),
  kind: z.enum(['all', 'photo', 'video']).default('all'),
  order: z.enum(['asc', 'desc']).default('desc'),
  q: z.string().trim().max(255).optional(),
  starred: z.enum(['1', 'true', '0', 'false']).optional(),
  albumId: z.string().trim().min(1).max(191).optional(),
  tzOffset: z.coerce.number().int().min(-840).max(840).default(0),
})

export type GalleryCursor = { galleryAt: Date; id: string }

/** Opaque keyset cursor over the stable (galleryAt, id) ordering. */
export function encodeGalleryCursor(row: { galleryAt: Date | string; id: string }): string {
  const galleryAt = row.galleryAt instanceof Date ? row.galleryAt : new Date(row.galleryAt)
  return Buffer.from(JSON.stringify({ v: 1, g: galleryAt.toISOString(), i: row.id }), 'utf8').toString('base64url')
}

export function decodeGalleryCursor(cursor: string): GalleryCursor {
  try {
    const payload: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (typeof payload !== 'object' || payload === null) throw new Error('bad cursor')
    const { g, i } = payload as { g?: unknown; i?: unknown }
    if (typeof g !== 'string' || typeof i !== 'string' || !i) throw new Error('bad cursor')
    const galleryAt = new Date(g)
    if (Number.isNaN(galleryAt.getTime())) throw new Error('bad cursor')
    return { galleryAt, id: i }
  } catch {
    throw new HttpError(400, 'INVALID_CURSOR', 'Invalid cursor.')
  }
}

/**
 * UTC range [start, end) covering one local calendar day. Local wall time is
 * UTC minus `tzOffset` minutes, so local midnight is Date.UTC(...) plus the
 * offset. Returns null for anything that is not a real YYYY-MM-DD date.
 */
export function localDayRangeUtc(
  date: string,
  tzOffset: number,
): { start: Date; end: Date } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const startMs = Date.UTC(year, month - 1, day) + tzOffset * 60_000
  const wall = new Date(startMs - tzOffset * 60_000)
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() !== month - 1 ||
    wall.getUTCDate() !== day
  ) {
    return null
  }
  return { start: new Date(startMs), end: new Date(startMs + 86_400_000) }
}

// Prisma returns Date instances; accepting strings keeps serialization safe
// for rows that already carry ISO strings.
function toIsoString(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

/** Escape LIKE wildcards so a search term matches literally (! is the escape char). */
function escapeLikeTerm(term: string): string {
  return term.replace(/[!%_]/g, (ch) => `!${ch}`)
}

type GalleryRow = ThumbnailSource & {
  id: string
  name: string
  mimeType: string
  createdAt: Date
  capturedAt: Date | null
  galleryAt: Date
  starred: boolean
  thumbnailPositionX: number
  thumbnailPositionY: number
}

// Fetch one extra row instead of counting the whole library. Keep owner and
// active status first in the existing (user_id, status, gallery_at, id) index.
export function buildGalleryQuery(
  userId: string,
  query: z.infer<typeof galleryQuerySchema>,
): Prisma.Sql {
  const dir = query.order
  const descending = dir === 'desc'
  // The only interpolated identifiers are these fixed literals, chosen from
  // the validated enum -- never from user input.
  const orderDir = Prisma.raw(descending ? 'DESC' : 'ASC')
  const cursorOp = descending ? Prisma.raw('<') : Prisma.raw('>')
  const conditions: Prisma.Sql[] = [
    Prisma.sql`files.user_id = ${userId}`,
    Prisma.sql`files.status = 'active'`,
  ]

  if (query.kind === 'photo') {
    conditions.push(Prisma.sql`files.mime_type LIKE 'image/%'`)
  } else if (query.kind === 'video') {
    conditions.push(Prisma.sql`files.mime_type LIKE 'video/%'`)
  } else {
    conditions.push(Prisma.sql`(files.mime_type LIKE 'image/%' OR files.mime_type LIKE 'video/%')`)
  }

  if (query.starred === '1' || query.starred === 'true') {
    conditions.push(Prisma.sql`files.starred = TRUE`)
  }

  if (query.albumId) {
    conditions.push(Prisma.sql`EXISTS (
      SELECT 1 FROM album_files
      INNER JOIN albums ON albums.id = album_files.album_id
      WHERE album_files.file_id = files.id
        AND album_files.album_id = ${query.albumId}
        AND albums.user_id = ${userId}
    )`)
  }

  if (query.q) {
    const evidence = galleryEvidence(userId, query.q)
    const range = localDayRangeUtc(query.q, query.tzOffset)
    const name = Prisma.sql`files.name LIKE ${`%${escapeLikeTerm(query.q)}%`} ESCAPE '!'`
    // A full ISO date also matches the half-open local day range.
    const nameOrDate = range
      ? Prisma.sql`(${name} OR (files.gallery_at >= ${range.start} AND files.gallery_at < ${range.end}))`
      : name
    conditions.push(evidence ? Prisma.sql`(${nameOrDate} OR ${evidence})` : nameOrDate)
  }

  if (query.cursor) {
    const cursor = decodeGalleryCursor(query.cursor)
    // MySQL 8.4 scanned the preceding pages for a row-value comparison.
    // Spell out the two ranges so even a burst with identical timestamps
    // can seek on the final ID column rather than use an OFFSET.
    conditions.push(Prisma.sql`(files.gallery_at ${cursorOp} ${cursor.galleryAt}
      OR (files.gallery_at = ${cursor.galleryAt} AND files.id ${cursorOp} ${cursor.id}))`)
  }

  // MySQL 8.4 can choose an ordered full scan for the prepared LIMIT even
  // when EXPLAIN with literals predicts a range seek. Only constrain the
  // main timeline; sparse favorites and albums have other useful indexes.
  const indexHint = query.albumId || query.starred === '1' || query.starred === 'true'
    ? Prisma.empty
    : Prisma.sql`FORCE INDEX (files_user_id_status_gallery_at_id_idx)`
  const where = conditions.reduce(
    (accumulator, condition) => Prisma.sql`${accumulator} AND ${condition}`,
    Prisma.sql`WHERE 1 = 1`,
  )

  return Prisma.sql`
    SELECT files.id AS id, files.name AS name, files.mime_type AS mimeType,
           files.created_at AS createdAt, files.captured_at AS capturedAt,
           files.gallery_at AS galleryAt, files.starred AS starred,
           files.user_id AS userId, files.provider AS provider,
           files.connected_account_id AS connectedAccountId, files.provider_file_id AS providerFileId,
           files.checksum AS checksum, files.size_bytes AS sizeBytes,
           files.thumbnailPositionX, files.thumbnailPositionY,
           files.thumbnailOverrideVersion, files.thumbnailOverrideSource
    FROM files ${indexHint}
    ${where}
    ORDER BY files.gallery_at ${orderDir}, files.id ${orderDir}
    LIMIT ${query.limit + 1}
  `
}

galleryRouter.get('/', async (req: AuthRequest, res, next) => {
  try {
    const query = galleryQuerySchema.parse(req.query)
    const userId = req.user!.id

    if (query.q) res.set('Cache-Control', 'private, no-store')
    const rows = await prisma.$queryRaw<GalleryRow[]>(buildGalleryQuery(userId, query))

    const hasMore = rows.length > query.limit
    const page = hasMore ? rows.slice(0, query.limit) : rows
    return res.json({
      files: page.map((file) => ({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        createdAt: toIsoString(file.createdAt),
        capturedAt: toIsoString(file.capturedAt),
        galleryAt: toIsoString(file.galleryAt),
        starred: file.starred,
        thumbnailPositionX: file.thumbnailPositionX ?? 0.5,
        thumbnailPositionY: file.thumbnailPositionY ?? 0.5,
        thumbnailVersion: thumbnailVersion(file),
      })),
      nextCursor: hasMore ? encodeGalleryCursor(page[page.length - 1]) : null,
    })
  } catch (error) {
    return next(error)
  }
})
