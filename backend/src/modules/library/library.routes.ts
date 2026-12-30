import { Prisma } from '@prisma/client'
import { type Response, Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  type AuthRequest,
  authenticatedUser,
  requireAuth,
} from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { galleryResidentGrants } from '../media/thumbnail-batch.js'
import {
  albumCovers,
  albumNotFound,
  countActiveMediaInAlbum,
  findOwnedAlbum,
  serializeAlbum,
  updateAlbumMembership,
} from './album-library.js'

const MAX_BATCH = 100
const MAX_FILE_ID_LENGTH = 191
const MAX_ALBUM_NAME_LENGTH = 255
const fileIdsSchema = z.array(z.string().trim().min(1).max(MAX_FILE_ID_LENGTH)).max(MAX_BATCH)
const starsPatchSchema = z.object({ fileIds: fileIdsSchema, starred: z.boolean() })
const albumNameSchema = z.object({ name: z.string().trim().min(1).max(MAX_ALBUM_NAME_LENGTH) })
const albumFilesSchema = z.object({ fileIds: fileIdsSchema, action: z.enum(['add', 'remove']) })

async function listStars(req: AuthRequest, res: Response) {
  // DESIGN: Stars include any active owned file, not just media.
  const files = await prisma.file.findMany({
    where: { userId: authenticatedUser(req).id, status: 'active', starred: true },
    select: { id: true },
    orderBy: { updatedAt: 'desc' },
  })
  return res.json({ fileIds: files.map((file) => file.id) })
}

async function updateStars(req: AuthRequest, res: Response) {
  const body = starsPatchSchema.parse(req.body)
  const fileIds = [...new Set(body.fileIds)]
  if (fileIds.length === 0) return res.json({ count: 0 })
  /* WHY: A metadata-only write must not bump @updatedAt or overwrite a concurrent rename's timestamp. */
  const count = await prisma.$executeRaw`
    UPDATE files SET starred = ${body.starred}
    WHERE user_id = ${authenticatedUser(req).id} AND status = 'active'
      AND starred <> ${body.starred} AND id IN (${Prisma.join(fileIds)})`
  return res.json({ count })
}

async function listAlbums(req: AuthRequest, res: Response) {
  res.set('Cache-Control', 'private, no-store')
  const userId = authenticatedUser(req).id
  const albums = await prisma.album.findMany({
    where: { userId },
    select: { id: true, name: true },
    orderBy: { createdAt: 'asc' },
  })
  if (albums.length === 0) return res.json({ albums: [], thumbnailGrants: [] })
  const covers = await albumCovers(userId)
  const thumbnailGrants = await galleryResidentGrants({ userId, sessionId: authenticatedUser(req).sessionId },
    albums.flatMap(album => { const cover = covers.get(album.id); return cover ? [cover.id] : [] }))
  return res.json({ albums: albums.map((album) => serializeAlbum(album, covers.get(album.id))), thumbnailGrants })
}

async function createAlbum(req: AuthRequest, res: Response) {
  const body = albumNameSchema.parse(req.body)
  const album = await prisma.album.create({
    data: { userId: authenticatedUser(req).id, name: body.name },
    select: { id: true, name: true },
  })
  return res.status(HTTP.CREATED).json({ album: serializeAlbum(album) })
}

async function renameAlbum(req: AuthRequest, res: Response) {
  const body = albumNameSchema.parse(req.body)
  const albumId = String(req.params.id)
  const userId = authenticatedUser(req).id
  const result = await prisma.album.updateMany({
    where: { id: albumId, userId },
    data: { name: body.name },
  })
  if (result.count === 0) throw albumNotFound()
  const album = await findOwnedAlbum(userId, albumId)
  const cover = (await albumCovers(userId, albumId)).get(albumId)
  return res.json({ album: serializeAlbum(album, cover) })
}

async function deleteAlbum(req: AuthRequest, res: Response) {
  const albumId = String(req.params.id)
  // WHY: Missing, already deleted, and other owners' albums must all return 404; memberships cascade.
  const result = await prisma.album.deleteMany({
    where: { id: albumId, userId: authenticatedUser(req).id },
  })
  if (result.count === 0) throw albumNotFound()
  return res.json({ ok: true })
}

async function updateAlbumFiles(req: AuthRequest, res: Response) {
  const body = albumFilesSchema.parse(req.body)
  const albumId = String(req.params.id)
  const userId = authenticatedUser(req).id
  await findOwnedAlbum(userId, albumId)
  await updateAlbumMembership({ albumId, userId }, body)
  const count = await countActiveMediaInAlbum(userId, albumId)
  return res.json({ count })
}

export const libraryRouter = Router()
libraryRouter.use(requireAuth)
libraryRouter.get('/stars', listStars)
libraryRouter.patch('/stars', updateStars)
libraryRouter.get('/albums', listAlbums)
libraryRouter.post('/albums', createAlbum)
libraryRouter.patch('/albums/:id', renameAlbum)
libraryRouter.delete('/albums/:id', deleteAlbum)
libraryRouter.patch('/albums/:id/files', updateAlbumFiles)
