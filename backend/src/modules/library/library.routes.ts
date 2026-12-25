import { Prisma } from '@prisma/client'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { thumbnailVersion, type ThumbnailSource } from '../media/version.js'

export const libraryRouter = Router()
libraryRouter.use(requireAuth)

const MAX_BATCH = 100

// Albums are media-only: a file counts toward (or can join) an album only
// when it belongs to the caller, is still active, and is media (image/* or
// video/*) — the same definition the file listing uses for kind=media.
// Stars are deliberately broader (see GET /stars): any active owned file
// can be starred, media or not.
const mediaFilter: Prisma.FileWhereInput = {
  OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }],
}

// Batch endpoints are idempotent and tolerant of stale/migration client
// state: ids are deduplicated here, and ids that no longer resolve to an
// eligible file are silently skipped by every query below (never an error,
// never another owner's file). An empty array is a valid no-op so a client
// can safely re-send an already-applied request.
function dedupeIds(fileIds: string[]): string[] {
  return [...new Set(fileIds)]
}

const fileIdsSchema = z.array(z.string().trim().min(1).max(191)).max(MAX_BATCH)

const starsPatchSchema = z.object({
  fileIds: fileIdsSchema,
  starred: z.boolean(),
})

const albumNameSchema = z.string().trim().min(1).max(255)

const albumFilesSchema = z.object({
  fileIds: fileIdsSchema,
  action: z.enum(['add', 'remove']),
})

type AlbumCover = ThumbnailSource & { thumbnailPositionX: number; thumbnailPositionY: number }

function serializeAlbum(album: { id: string; name: string }, count: number, cover: AlbumCover | undefined) {
  return {
    id: album.id, name: album.name, count,
    coverFileId: cover?.id ?? null,
    coverThumbnailVersion: cover ? thumbnailVersion(cover) : null,
    coverThumbnailPositionX: cover?.thumbnailPositionX ?? null,
    coverThumbnailPositionY: cover?.thumbnailPositionY ?? null,
  }
}

// Resolve one cover per album in a single bounded-result query, ordered like
// the first page of /gallery?albumId=... . Both sides of the membership are
// owner-scoped so corrupt/cross-owner links cannot disclose a file identity.
async function albumCovers(userId: string, albumId?: string) {
  // Rank only keys, not provider identifiers/checksums, for each membership.
  // Count and cover come from the same snapshot, without a second file scan.
  const covers = await prisma.$queryRaw<(AlbumCover & { albumId: string; mediaCount: bigint })[]>(Prisma.sql`
    SELECT ranked.albumId, ranked.mediaCount, cover.id, cover.user_id AS userId, cover.provider,
           cover.connected_account_id AS connectedAccountId, cover.provider_file_id AS providerFileId,
           cover.checksum, cover.size_bytes AS sizeBytes, cover.mime_type AS mimeType,
           cover.thumbnailOverrideVersion, cover.thumbnailOverrideSource, cover.thumbnailPositionX, cover.thumbnailPositionY
    FROM (
      SELECT af.album_id AS albumId, f.id,
             COUNT(*) OVER (PARTITION BY af.album_id) AS mediaCount,
             ROW_NUMBER() OVER (PARTITION BY af.album_id ORDER BY f.gallery_at DESC, f.id DESC) AS coverRank
      FROM album_files af
      INNER JOIN albums a ON a.id = af.album_id AND a.user_id = ${userId}
      INNER JOIN files f ON f.id = af.file_id AND f.user_id = ${userId} AND f.status = 'active' AND f.deleted_at IS NULL
      WHERE (f.mime_type LIKE 'image/%' OR f.mime_type LIKE 'video/%')
        ${albumId ? Prisma.sql`AND a.id = ${albumId}` : Prisma.empty}
    ) ranked
    INNER JOIN files cover ON cover.id = ranked.id
    WHERE ranked.coverRank = 1
  `)
  return new Map(covers.map((cover) => [cover.albumId, cover]))
}

function albumNotFound() {
  return new HttpError(404, 'ALBUM_NOT_FOUND', 'Album not found.')
}

async function findOwnedAlbum(userId: string, albumId: string) {
  const album = await prisma.album.findFirst({
    where: { id: albumId, userId },
    select: { id: true, name: true },
  })
  if (!album) throw albumNotFound()
  return album
}

async function countActiveMediaInAlbum(userId: string, albumId: string): Promise<number> {
  return prisma.albumFile.count({
    where: {
      albumId,
      album: { userId },
      file: { userId, status: 'active', ...mediaFilter },
    },
  })
}

async function eligibleAlbumFileIds(userId: string, fileIds: string[]): Promise<string[]> {
  if (fileIds.length === 0) return []
  const files = await prisma.file.findMany({
    where: { id: { in: fileIds }, userId, status: 'active', ...mediaFilter },
    select: { id: true },
  })
  const eligible = new Set(files.map((file) => file.id))
  return fileIds.filter((id) => eligible.has(id))
}

libraryRouter.get('/stars', async (req: AuthRequest, res, next) => {
  try {
    // Any file type can be starred (PDFs, text files, …), not just media;
    // only ownership and active status scope the result.
    const files = await prisma.file.findMany({
      where: { userId: req.user!.id, status: 'active', starred: true },
      select: { id: true },
      orderBy: { updatedAt: 'desc' },
    })
    return res.json({ fileIds: files.map((file) => file.id) })
  } catch (error) {
    return next(error)
  }
})

libraryRouter.patch('/stars', async (req: AuthRequest, res, next) => {
  try {
    const body = starsPatchSchema.parse(req.body)
    const fileIds = dedupeIds(body.fileIds)
    if (fileIds.length === 0) return res.json({ count: 0 })
    // One parameterized write for the whole selection. A Prisma updateMany
    // would bump @updatedAt for a metadata-only operation; writing timestamps
    // read earlier could roll back a concurrent rename's modification time.
    const count = await prisma.$executeRaw`
      UPDATE files SET starred = ${body.starred}
      WHERE user_id = ${req.user!.id} AND status = 'active'
        AND starred <> ${body.starred} AND id IN (${Prisma.join(fileIds)})`
    return res.json({ count })
  } catch (error) {
    return next(error)
  }
})

libraryRouter.get('/albums', async (req: AuthRequest, res, next) => {
  try {
    const albums = await prisma.album.findMany({
      where: { userId: req.user!.id },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
    })
    if (!albums.length) return res.json({ albums: [] })
    const covers = await albumCovers(req.user!.id)
    return res.json({ albums: albums.map(album => {
      const cover = covers.get(album.id)
      return serializeAlbum(album, Number(cover?.mediaCount ?? 0), cover)
    }) })
  } catch (error) {
    return next(error)
  }
})

libraryRouter.post('/albums', async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({ name: albumNameSchema }).parse(req.body)
    const album = await prisma.album.create({
      data: { userId: req.user!.id, name: body.name },
      select: { id: true, name: true },
    })
    return res.status(201).json({ album: serializeAlbum(album, 0, undefined) })
  } catch (error) {
    return next(error)
  }
})

libraryRouter.patch('/albums/:id', async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({ name: albumNameSchema }).parse(req.body)
    const albumId = String(req.params.id)
    const result = await prisma.album.updateMany({
      where: { id: albumId, userId: req.user!.id },
      data: { name: body.name },
    })
    if (result.count === 0) throw albumNotFound()
    const album = await findOwnedAlbum(req.user!.id, albumId)
    const cover = (await albumCovers(req.user!.id, albumId)).get(albumId)
    return res.json({ album: serializeAlbum(album, Number(cover?.mediaCount ?? 0), cover) })
  } catch (error) {
    return next(error)
  }
})

libraryRouter.delete('/albums/:id', async (req: AuthRequest, res, next) => {
  try {
    const albumId = String(req.params.id)
    // Cross-owner and missing ids are indistinguishable (404), and deleting
    // an already-deleted (or never-owned) album repeats as a 404 rather than
    // leaking existence — the membership rows cascade away with the album.
    const result = await prisma.album.deleteMany({
      where: { id: albumId, userId: req.user!.id },
    })
    if (result.count === 0) throw albumNotFound()
    return res.json({ ok: true })
  } catch (error) {
    return next(error)
  }
})

libraryRouter.patch('/albums/:id/files', async (req: AuthRequest, res, next) => {
  try {
    const body = albumFilesSchema.parse(req.body)
    const albumId = String(req.params.id)
    await findOwnedAlbum(req.user!.id, albumId)

    const deduped = dedupeIds(body.fileIds)
    if (body.action === 'add') {
      const fileIds = await eligibleAlbumFileIds(req.user!.id, deduped)
      if (fileIds.length > 0) {
        await prisma.albumFile.createMany({
          data: fileIds.map((fileId) => ({ albumId, fileId })),
          skipDuplicates: true,
        })
      }
    } else {
      // Removal is scoped by the album's owner as well as the album itself,
      // so a row can never be deleted through someone else's album. Files
      // that are missing, foreign, inactive, or non-media are no-ops here:
      // they could only have been linked while eligible, and unlinking must
      // stay possible even after a file stops being eligible (e.g. it was
      // trashed) — otherwise membership could never be cleaned up.
      if (deduped.length > 0) {
        await prisma.albumFile.deleteMany({
          where: { albumId, album: { userId: req.user!.id }, fileId: { in: deduped } },
        })
      }
    }

    const count = await countActiveMediaInAlbum(req.user!.id, albumId)
    return res.json({ count })
  } catch (error) {
    return next(error)
  }
})
