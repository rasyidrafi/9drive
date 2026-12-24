import { Router } from 'express'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'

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

galleryRouter.get('/', async (req: AuthRequest, res, next) => {
  try {
    const query = galleryQuerySchema.parse(req.query)
    const dir = query.order
    const userId = req.user!.id

    // `kind=all` owns the top-level OR, so search and the cursor predicate
    // (each an OR of their own) compose through AND instead of colliding.
    const and: Prisma.FileWhereInput[] = []

    if (query.q) {
      const range = localDayRangeUtc(query.q, query.tzOffset)
      // A full ISO date matches by name or by local gallery day; any other
      // term matches by name only.
      and.push(
        range
          ? { OR: [{ name: { contains: query.q } }, { galleryAt: { gte: range.start, lt: range.end } }] }
          : { name: { contains: query.q } },
      )
    }

    if (query.cursor) {
      const cursor = decodeGalleryCursor(query.cursor)
      and.push({
        OR:
          dir === 'desc'
            ? [
                { galleryAt: { lt: cursor.galleryAt } },
                { galleryAt: cursor.galleryAt, id: { lt: cursor.id } },
              ]
            : [
                { galleryAt: { gt: cursor.galleryAt } },
                { galleryAt: cursor.galleryAt, id: { gt: cursor.id } },
              ],
      })
    }

    const where: Prisma.FileWhereInput = {
      userId,
      status: 'active',
      ...(query.kind === 'photo'
        ? { mimeType: { startsWith: 'image/' } }
        : query.kind === 'video'
          ? { mimeType: { startsWith: 'video/' } }
          : { OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }] }),
      ...(query.starred === '1' || query.starred === 'true' ? { starred: true } : {}),
      // Album membership is scoped through the album's owner, so a foreign
      // (or missing) albumId simply yields an empty page.
      ...(query.albumId
        ? { albumFiles: { some: { albumId: query.albumId, album: { userId } } } }
        : {}),
      ...(and.length > 0 ? { AND: and } : {}),
    }

    // Fetch one extra row to learn whether another page exists.
    const rows = await prisma.file.findMany({
      where,
      select: {
        id: true,
        name: true,
        mimeType: true,
        createdAt: true,
        capturedAt: true,
        galleryAt: true,
        starred: true,
      },
      orderBy: [{ galleryAt: dir }, { id: dir }],
      take: query.limit + 1,
    })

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
      })),
      nextCursor: hasMore ? encodeGalleryCursor(page[page.length - 1]) : null,
    })
  } catch (error) {
    return next(error)
  }
})
